import { getDb } from "../db/schema.js";
import { getConfig } from "./config.js";
import { getExecutor } from "./executor.js";
import { invokeTool } from "./gateway.js";
import { onExtensionMessage } from "./extension-link.js";
import { groupOf, isLockApp, type MinuteGroup } from "./groups.js";
import {
  activeInterventions,
  cancelIntervention,
  createIntervention,
  getIntervention,
  lastExecutedAt,
  markExecuted,
  outcomesDue,
  pauseIntervention,
  resumeIntervention,
  setOutcome,
  snoozedSince,
  snoozeIntervention,
  updatePlan,
  type ExecutedBy,
  type Intervention,
  type Plan,
  type Rule,
} from "./interventions.js";
import { dominantForeground, MINUTE_MS } from "./minute.js";
import { isPaused, pauseStatus, resume, setPause, type PausePreset } from "./pause.js";
import { collectorAliveFor, dayStartOf, USER_ID } from "./tracker.js";
import { computeWorkspace } from "./workspace.js";

// Runs decided interventions through their grace period, every few seconds:
//   R1 pauses while the user is away from entertainment and resumes if they
//      come back before the original deadline, otherwise it is cancelled.
//   R2 is cancelled as soon as the user starts productive work.
//   At the deadline the action runs. Every run goes through runIntervention,
//   so a deadline, the banner's "close now" and a tool call can never run the
//   same intervention twice.
// Also handles restarts, sleep, the pause switch and the 10-minute outcome.

export const STEP_MS = 5_000;
/** A gap this long between steps means the PC slept (or the process hung). */
const SLEEP_GAP_MS = 30_000;
export const OUTCOME_AFTER_MS = 10 * MINUTE_MS;
// How much "now" to look at for the current foreground.
const NOW_WINDOW_MS = 3_000;

let lastStepAt: number | null = null;

/** Intervention group of whatever is in front right now. */
export function currentGroup(now: number): MinuteGroup | null {
  const cfg = getConfig();
  const fg = dominantForeground(getDb(), USER_ID, now - NOW_WINDOW_MS, now);
  if (!fg) return null;
  if (isLockApp(cfg, fg.app)) return "idle";
  return groupOf(cfg, fg.category);
}

export async function startIntervention(rule: Rule, plan: Plan, graceMs: number, now: number): Promise<Intervention> {
  const it = createIntervention(rule, plan, graceMs, now);
  console.log(`[intervention] #${it.id} ${rule} decided, grace ${Math.round(graceMs / 1000)}s`);
  await getExecutor().showBanner(it, Math.round(graceMs / 1000));
  return it;
}

export async function cancel(it: Intervention, reason: string, result?: Record<string, unknown>): Promise<void> {
  cancelIntervention(it.id, reason, result);
  console.log(`[intervention] #${it.id} ${it.rule} cancelled: ${reason}`);
  if (it.status === "pending") await getExecutor().hideBanner(it);
}

// Interventions being run right now. Everything that runs one (deadline,
// "close now", MCP tool) lives in this process, so this is enough to make a
// second, late or concurrent request a no-op.
const running = new Set<number>();

// Interventions handed to OpenClaw right now (Gateway /tools/invoke). The MCP
// tool call that comes back for one of these is the rule's own run (gateway),
// not a chat request (agent). Only this process can set it, so the LLM cannot
// pass itself off as the gateway.
const dispatching = new Set<number>();

const TOOL_FOR = { R1: "close_entertainment_tabs", R2: "start_focus_mode" } as const;

/**
 * Runs a rule's action through OpenClaw: Gateway /tools/invoke → our MCP tool
 * → runIntervention(gateway). If that did not run it (OpenClaw down, error,
 * timeout, no token), the guardian runs it itself (fallback). A call that
 * arrives after the fallback is ignored by runIntervention.
 */
export async function dispatch(id: number, now: number): Promise<boolean> {
  if (running.has(id) || dispatching.has(id)) return false;
  const it = getIntervention(id);
  if (!it || (it.status !== "pending" && it.status !== "paused") || (it.rule !== "R1" && it.rule !== "R2")) return false;
  dispatching.add(id);
  try {
    await invokeTool(TOOL_FOR[it.rule], { interventionId: id });
  } catch (err) {
    console.warn(`[intervention] #${id} OpenClaw route failed (${err instanceof Error ? err.message : String(err)}), running it directly`);
  } finally {
    dispatching.delete(id);
  }
  const after = getIntervention(id);
  if (after && after.status === "executed") return true;
  return runIntervention(id, "fallback", now);
}

/**
 * Runs a pending or paused intervention's action once. Returns false when it
 * is not active any more or is already being run.
 */
export async function runIntervention(id: number, by: ExecutedBy, now: number): Promise<boolean> {
  if (running.has(id)) return false;
  const it = getIntervention(id);
  if (!it || (it.status !== "pending" && it.status !== "paused")) return false;
  running.add(id);
  try {
    const res = await getExecutor().execute(it);
    if (!res.ok) {
      // e.g. the extension is not connected: record it; the rule fires again
      // on a later tick if the situation persists.
      await cancel(it, "execution_failed", res.detail);
      return false;
    }
    markExecuted(it.id, by, res.detail, now);
    console.log(`[intervention] #${it.id} ${it.rule} executed by ${by}`);
    return true;
  } finally {
    running.delete(id);
  }
}

/** Restart recovery: drop what expired while the guardian was down, re-show banners for the rest. */
export async function recover(now: number): Promise<void> {
  for (const it of activeInterventions()) {
    if (it.status === "pending" && (it.graceUntil ?? 0) <= now) await cancel(it, "expired_while_down");
    else if (it.status === "paused" && (it.plan.cancelAt ?? 0) <= now) await cancel(it, "user_left");
    else if (it.status === "pending") await getExecutor().showBanner(it, Math.round(((it.graceUntil ?? now) - now) / 1000));
  }
}

// Steps are serialized: the timer loop and a banner "close now" must never run
// the same deadline twice.
let stepChain: Promise<void> = Promise.resolve();

/** Runs fn after any step (or other queued change) in progress, never alongside one. */
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = stepChain.then(fn);
  stepChain = run.then(() => {}, () => {});
  return run;
}

/** One pass over active interventions (queued behind any pass in progress). */
export function step(now: number): Promise<void> {
  return queued(() => doStep(now));
}

async function doStep(now: number): Promise<void> {
  const cfg = getConfig();
  const db = getDb();
  const slept = lastStepAt !== null && now - lastStepAt > SLEEP_GAP_MS;
  lastStepAt = now;
  const active = activeInterventions();
  if (active.length === 0) return;

  if (isPaused(now)) {
    for (const it of active) await cancel(it, "guardian_paused");
    return;
  }
  const alive = collectorAliveFor(db, cfg, now - MINUTE_MS, now);
  const grp = alive ? currentGroup(now) : null;

  for (const it of active) {
    const deadlinePassed = it.status === "pending" && (it.graceUntil ?? 0) <= now;
    if (slept && deadlinePassed) {
      await cancel(it, "expired_while_asleep"); // never act on a user who was not there
      continue;
    }
    if (!alive) {
      if (deadlinePassed) await cancel(it, "collector_down");
      continue;
    }

    if (running.has(it.id) || dispatching.has(it.id)) continue;
    if (it.rule === "R1") {
      if (it.status === "pending" && grp !== "entertainment") {
        pauseIntervention(it.id, now);
        await getExecutor().hideBanner(it);
        console.log(`[intervention] #${it.id} R1 paused (user left entertainment)`);
        continue;
      }
      if (it.status === "paused") {
        if ((it.plan.cancelAt ?? 0) <= now) await cancel(it, "user_left");
        else if (grp === "entertainment") {
          resumeIntervention(it.id, now);
          await getExecutor().showBanner(it, Math.round((it.pausedRemaining ?? 0) / 1000));
          console.log(`[intervention] #${it.id} R1 resumed`);
        }
        continue;
      }
    }
    if (it.rule === "R2" && grp === "productive") {
      updatePlan(it.id, { cancelledAt: now }); // R2's rest (and its re-warning) counts from here
      await cancel(it, "user_started_productive");
      continue;
    }
    if (deadlinePassed) await dispatch(it.id, now);
  }
}

/**
 * The user pressed "close now" on a banner: run the intervention right away
 * instead of waiting out the grace period.
 */
export async function closeNow(id: number, now: number): Promise<boolean> {
  const it = getIntervention(id);
  if (!it || (it.status !== "pending" && it.status !== "paused")) return false;
  updatePlan(id, { closedNowAt: now });
  console.log(`[intervention] #${id} close-now requested from banner`);
  return dispatch(id, now);
}

/** by: who asked (the rule's own gateway run, or the agent in chat); logged by the MCP server. */
export type AgentRequest =
  | { ok: true; id: number; rule: Rule; executedNow: boolean; by: ExecutedBy }
  | { ok: false; reason: "no_active_intervention" | "not_active" | "wrong_rule"; id?: number; by: ExecutedBy };

/**
 * An MCP tool asked to run a running R1/R2 now: either the rule's own run that
 * the guardian handed to OpenClaw (gateway), or the user asking the agent in
 * chat (agent). Only a pending or paused intervention of the same rule is
 * accepted; without an id the running one of that rule is used.
 */
export async function requestByAgent(rule: "R1" | "R2", id: number | undefined, now: number): Promise<AgentRequest> {
  const it = id === undefined ? activeInterventions().find((x) => x.rule === rule) : getIntervention(id);
  if (!it) return { ok: false, reason: id === undefined ? "no_active_intervention" : "not_active", by: "agent" };
  const by: ExecutedBy = dispatching.has(it.id) ? "gateway" : "agent";
  if (it.rule !== rule) return { ok: false, reason: "wrong_rule", id: it.id, by };
  if (it.status !== "pending" && it.status !== "paused") return { ok: false, reason: "not_active", id: it.id, by };
  if (by === "agent") console.log(`[intervention] #${it.id} ${rule} run requested by agent`);
  const executedNow = await runIntervention(it.id, by, now);
  return { ok: true, id: it.id, rule, executedNow, by };
}

export const SNOOZE_MAX_MINUTES = 10;

export type SnoozeResult =
  | { ok: true; id: number; rule: Rule; minutes: number; status: "pending" | "paused"; secondsLeft: number }
  | { ok: false; reason: "bad_minutes" | "no_active_intervention" | "not_active" | "wrong_rule" | "rewarning" | "already_snoozed_today" | "already_running" };

/**
 * The user asked in chat to push a running R1/R2 back ("10 more minutes").
 * 1–SNOOZE_MAX_MINUTES minutes, regular R1/R2 only (not re-warnings), once a
 * day per rule. A paused R1 gets more time left; leaving entertainment still
 * pauses it as before, and the original deadline moves with the snooze.
 */
export function snooze(id: number | undefined, minutes: number, now: number): Promise<SnoozeResult> {
  return queued(async (): Promise<SnoozeResult> => {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > SNOOZE_MAX_MINUTES) return { ok: false, reason: "bad_minutes" };
    const it = id === undefined
      ? activeInterventions().find((x) => x.rule === "R1" || x.rule === "R2")
      : getIntervention(id);
    if (!it) return { ok: false, reason: id === undefined ? "no_active_intervention" : "not_active" };
    if (it.status !== "pending" && it.status !== "paused") return { ok: false, reason: "not_active" };
    if (it.rule !== "R1" && it.rule !== "R2") return { ok: false, reason: "wrong_rule" };
    if (it.plan["rewarn"]) return { ok: false, reason: "rewarning" };
    if (running.has(it.id) || dispatching.has(it.id) || (it.status === "pending" && (it.graceUntil ?? 0) <= now)) {
      return { ok: false, reason: "already_running" };
    }
    if (it.plan.snoozedAt !== undefined || snoozedSince(it.rule, dayStartOf(getConfig(), now))) {
      return { ok: false, reason: "already_snoozed_today" };
    }
    const ms = minutes * MINUTE_MS;
    if (!snoozeIntervention(it.id, ms, { snoozedAt: now, snoozedMinutes: minutes, snoozedBy: "agent" })) {
      return { ok: false, reason: "not_active" };
    }
    const after = getIntervention(it.id)!;
    console.log(`[intervention] #${it.id} ${it.rule} snoozed ${minutes}m by agent`);
    const secondsLeft = after.status === "pending"
      ? Math.round(((after.graceUntil ?? now) - now) / 1000)
      : Math.round((after.pausedRemaining ?? 0) / 1000);
    if (after.status === "pending") {
      // Replace the banner everywhere: new countdown and the "snoozed" label.
      await getExecutor().hideBanner(after);
      await getExecutor().showBanner(after, secondsLeft);
    }
    return { ok: true, id: it.id, rule: it.rule, minutes, status: after.status as "pending" | "paused", secondsLeft };
  });
}

/** Focus mode opens the work sites as new tabs every time: at most one request per this long. */
export const FOCUS_REQUEST_EVERY_MS = 10 * MINUTE_MS;

export type FocusRequest =
  | { ok: true; id: number; executed: boolean; supersededR1: number | null }
  | { ok: false; reason: "r2_active" | "too_soon"; retryInSeconds?: number };

/**
 * The user asked in chat for focus mode with no R2 running (start_focus_now).
 * Runs right away as its own rule, R2_REQUEST: no grace, banner or webhook,
 * and no R2 rest period (tying it to R2's rest would let the user buy 45
 * minutes by asking and closing the tabs). Priority R2 > R2_REQUEST > R1: a
 * running R2 wins (the agent should run that one instead), a running R1 is
 * cancelled because focus mode closes entertainment tabs anyway. Works while
 * interventions are paused or the user is exercising: the user asked for it.
 */
export function startFocusNow(now: number): Promise<FocusRequest> {
  return queued(async (): Promise<FocusRequest> => {
    const active = activeInterventions();
    if (active.some((x) => x.rule === "R2")) return { ok: false, reason: "r2_active" };
    const last = lastExecutedAt("R2_REQUEST");
    if (last !== null && now - last < FOCUS_REQUEST_EVERY_MS) {
      return { ok: false, reason: "too_soon", retryInSeconds: Math.ceil((last + FOCUS_REQUEST_EVERY_MS - now) / 1000) };
    }
    let supersededR1: number | null = null;
    for (const x of active) {
      if (x.rule !== "R1") continue;
      await cancel(x, "superseded_by_request");
      supersededR1 = x.id;
    }
    const it = createIntervention("R2_REQUEST", {
      requestedBy: "agent",
      ...(supersededR1 !== null ? { supersededR1 } : {}),
      // Decided here and kept in the plan, as for R2: the agent never sees it.
      workspace: computeWorkspace(getDb(), getConfig(), USER_ID, now),
    }, 0, now);
    console.log(`[intervention] #${it.id} R2_REQUEST focus mode requested by agent`);
    const executed = await runIntervention(it.id, "agent", now);
    return { ok: true, id: it.id, executed, supersededR1 };
  });
}

const PRESETS: readonly PausePreset[] = ["30m", "1h", "today", "manual"];

export function registerExtensionHandlers(): void {
  onExtensionMessage("close_now", async (msg) => {
    if (typeof msg["interventionId"] === "number") await closeNow(msg["interventionId"], Date.now());
  });
  // Popup "pause interventions": fixed presets only.
  onExtensionMessage("pause", async (msg) => {
    const preset = msg["preset"];
    if (typeof preset !== "string" || !PRESETS.includes(preset as PausePreset)) throw new Error("unknown preset");
    const now = Date.now();
    setPause(preset as PausePreset, "extension", now);
    await step(now); // cancel running interventions right away
    return pauseStatus(now);
  });
  onExtensionMessage("resume", () => {
    resume("extension");
    return pauseStatus(Date.now());
  });
  onExtensionMessage("status", () => pauseStatus(Date.now()));
}

/** Records the activity group 10 minutes after each executed intervention. */
export function recordOutcomes(now: number): void {
  const db = getDb();
  for (const it of outcomesDue(now, OUTCOME_AFTER_MS)) {
    const at = Math.floor(((it.executedAt ?? now) + OUTCOME_AFTER_MS) / MINUTE_MS) * MINUTE_MS;
    const row = db.prepare("SELECT grp FROM activity_minutes WHERE minute_start = ?").get(at) as { grp: string } | undefined;
    if (row) setOutcome(it.id, row.grp, at);
    else if (now > at + 5 * MINUTE_MS) setOutcome(it.id, "unknown", at);
  }
}

/** Test hook. */
export function resetStepClock(): void {
  lastStepAt = null;
}
