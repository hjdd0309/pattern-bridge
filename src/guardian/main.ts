// Guardian process: the intervention (judgment) layer. It never collects
// anything itself; it reads what the collector wrote to SQLite, judges the
// user's context once a minute, and acts on it.
import { getDb } from "../db/schema.js";
import { getConfig } from "./config.js";
import { onNewDay } from "./daily.js";
import { setExecutor } from "./executor.js";
import { startExtensionLink } from "./extension-link.js";
import { startMcpServer } from "./mcp-server.js";
import { RealExecutor } from "./real-executor.js";
import { recordOutcomes, recover, registerExtensionHandlers, step, STEP_MS } from "./manager.js";
import { evaluateRules } from "./rules.js";
import { notifyResumed } from "./messenger.js";
import { expireIfDue } from "./pause.js";
import { deleteState, getState, setState } from "./state.js";
import { dayStartOf, trackUpTo, USER_ID, type Context } from "./tracker.js";

const TICK_MS = 60_000;
// Judge each minute a few seconds after it ends, so the collector has flushed it.
const TICK_OFFSET_MS = 3_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;

function scheduleNext(): void {
  if (stopping) return;
  const now = Date.now();
  const next = Math.floor(now / TICK_MS) * TICK_MS + TICK_MS + TICK_OFFSET_MS;
  timer = setTimeout(() => void tick(next - TICK_OFFSET_MS - TICK_MS), next - now);
}

function describe(c: Context): string {
  const cur = c.current ? `${c.current.grp}${c.current.subcategory ? "/" + c.current.subcategory : ""}` : "-";
  return `now=${cur} streak=${c.streakMinutes}m today: productive=${c.today.productive}m consumption=${c.today.consumption}m idle=${c.today.idle}m`;
}

/** Runs the once-per-day work when the guardian day (05:00 start) has changed. */
function ensureDay(dayStart: number): void {
  if (getState<number>("dayStart") === dayStart) return;
  onNewDay(getDb(), getConfig(), USER_ID, dayStart, Date.now());
  setState("dayStart", dayStart);
}

async function tick(minuteStart: number): Promise<void> {
  let context: Context;
  try {
    ensureDay(dayStartOf(getConfig(), minuteStart + 60_000 - 1));
  } catch (err) {
    console.error("[guardian] daily work failed:", err instanceof Error ? err.message : err);
  }
  try {
    context = trackUpTo(getConfig(), minuteStart);
  } catch (err) {
    console.error("[guardian] tracking failed:", err instanceof Error ? err.message : err);
    scheduleNext();
    return;
  }
  if (!context.collectorAlive) {
    // Stale data would be judged as "still doing the last thing": skip rules.
    console.warn("[guardian] collector heartbeat is stale — judging paused");
    scheduleNext();
    return;
  }
  console.log(`[guardian] ${describe(context)}`);
  try {
    if (expireIfDue(Date.now())) notifyResumed();
  } catch (err) {
    console.error("[guardian] pause check failed:", err instanceof Error ? err.message : err);
  }
  try {
    await evaluateRules(context, Date.now());
  } catch (err) {
    console.error("[guardian] rule evaluation failed:", err instanceof Error ? err.message : err);
  }
  try {
    recordOutcomes(Date.now());
  } catch (err) {
    console.error("[guardian] outcome recording failed:", err instanceof Error ? err.message : err);
  }
  scheduleNext();
}

// Grace periods, deadlines and pause/resume run on a faster loop than the
// minute tick. Steps never overlap.
let stepTimer: ReturnType<typeof setInterval> | null = null;
let stepping = false;

function startStepLoop(): void {
  stepTimer = setInterval(() => {
    if (stepping) return;
    stepping = true;
    step(Date.now())
      .catch((err: unknown) => console.error("[guardian] step failed:", err instanceof Error ? err.message : err))
      .finally(() => { stepping = false; });
  }, STEP_MS);
}

// Sign of life for the dashboard, more often than the minute tick, so a
// stopped guardian shows as off within seconds. Removed on a clean stop.
const ALIVE_MS = 5_000;
let aliveTimer: ReturnType<typeof setInterval> | null = null;

function startAlive(): void {
  const beat = () => {
    try {
      setState("guardianAlive", { pid: process.pid, demo: getConfig().demo.enabled });
    } catch (err) {
      console.error("[guardian] alive mark failed:", err instanceof Error ? err.message : err);
    }
  };
  beat();
  aliveTimer = setInterval(beat, ALIVE_MS);
}

function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  if (timer) clearTimeout(timer);
  if (stepTimer) clearInterval(stepTimer);
  if (aliveTimer) clearInterval(aliveTimer);
  try {
    deleteState("guardianAlive");
  } catch { /* exiting anyway */ }
  console.log(`[guardian] ${signal} received, stopping`);
  process.exit(0);
}

export function startGuardian(): void {
  const cfg = getConfig();
  console.log(`[guardian] started (demo=${cfg.demo.enabled}, day starts ${cfg.day.startHour}:00)`);
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // Windows: closing the console window (SIGHUP) or Ctrl+Break (SIGBREAK).
  process.on("SIGHUP", () => shutdown("SIGHUP"));
  if (process.platform === "win32") process.on("SIGBREAK", () => shutdown("SIGBREAK"));
  startAlive();
  try {
    ensureDay(dayStartOf(cfg, Date.now()));
  } catch (err) {
    console.error("[guardian] daily work failed:", err instanceof Error ? err.message : err);
  }
  startExtensionLink();
  startMcpServer();
  setExecutor(new RealExecutor());
  registerExtensionHandlers();
  recover(Date.now())
    .catch((err: unknown) => console.error("[guardian] recovery failed:", err instanceof Error ? err.message : err))
    .finally(startStepLoop);
  scheduleNext();
}

startGuardian();
