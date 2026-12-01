import type Database from "better-sqlite3";
import { getDb } from "../db/schema.js";
import { computeBaseline, dayHours, getBaselineCached, recentDays, usualBy, type BaselineSet } from "./baseline.js";
import { getConfig, type GuardianConfig } from "./config.js";
import { dayTypeOf, shiftDays, statsForDay, type DayStats } from "./history.js";
import type { MinuteGroup } from "./groups.js";
import { MINUTE_MS } from "./minute.js";
import { getState } from "./state.js";
import { dayStartOf, USER_ID } from "./tracker.js";

// Numbers for the dashboard (npm run ui) and npm run guardian:report.
// Read-only: nothing here writes to the DB.
//
// Two kinds of data, kept apart all the way to the screen:
//   real — the interventions table: what actually happened on this PC.
//          mode NULL = recorded before the mode column (the test period, run
//          with demo values), demo = demo values, real = normal values.
//   sim  — sim_interventions, see replay.ts: what the rules would have done on days before the
//          guardian ran. Never mixed into the acceptance or route numbers,
//          since nobody reacted to a simulated intervention.

export type RunMode = "test" | "demo" | "real";

export type ActivityDay = {
  day: string;
  dayType: "weekday" | "weekend";
  minutes: Record<MinuteGroup, number>;
  active: number;
  categories: CategoryRow[];
};

export type CategoryRow = { key: string; grp: MinuteGroup; minutes: number };

export type CurvePoint = {
  /** Clock hour (0-23); the point is the cumulative minutes at the START of this hour. */
  hour: number;
  usual: number;
  deficitLine: number;
  /** Today's cumulative productive minutes; null for hours not reached yet. */
  today: number | null;
};

export type TimelineItem = {
  id: number;
  rule: string;
  at: number;
  /** How it ended, in one word for the chart. */
  end: "executed" | "closed_now" | "self_stopped" | "cancelled" | "running";
  status: string;
  executedBy: string | null;
  cancelReason: string | null;
  rewarn: boolean;
  snoozedMinutes: number | null;
  outcomeGrp: string | null;
  mode: RunMode;
};

export type Report = {
  generatedAt: number;
  demoConfig: boolean;
  /**
   * Last sign of life: the collector heartbeat (every 5 s) and the guardian's
   * alive mark (every 5 s, removed on a clean stop), with its demo flag.
   */
  status: { collectorAt: number | null; guardianAt: number | null; guardianDemo: boolean | null };
  today: {
    day: string;
    minutes: Record<MinuteGroup, number>;
    categories: CategoryRow[];
  };
  week: {
    days: ActivityDay[];
    categories: CategoryRow[];
  };
  productive: {
    dayType: "weekday" | "weekend";
    baselineDays: number;
    deficitRatio: number;
    enoughRatio: number;
    dailyMedian: number;
    enoughLine: number;
    now: { at: number; today: number; usual: number; deficitLine: number };
    points: CurvePoint[];
  };
  interventions: {
    period: { from: number | null; to: number | null };
    countsByMode: Record<RunMode, number>;
    timeline: TimelineItem[];
    byDay: Array<{ day: string; R1: number; R2: number; R2_REQUEST: number; R3: number }>;
  };
  acceptance: {
    /** Regular R1/R2 (not re-warnings) that have ended. */
    ended: number;
    selfStopped: number;
    closedNow: number;
    enforced: number;
    otherCancelled: number;
    /** Executed R1/R2 with a 10-minute outcome, and how many moved the right way. */
    outcomeChecked: number;
    outcomeChanged: number;
    focusRequests: number;
    rewarnings: number;
    snoozes: { count: number; minutes: number };
    pauses: { count: number; minutes: number; bySource: Record<string, number> };
  };
  routes: {
    /** Executed R1/R2/R2_REQUEST by who ran them. */
    counts: Record<"gateway" | "agent" | "fallback", number>;
    /** Median seconds from the grace deadline to the run, rule-scheduled runs only. */
    medianDelaySec: Record<"gateway" | "fallback", number | null>;
  };
  tools: {
    since: number | null;
    byTool: Array<{ tool: string; agent: number; gateway: number; failed: number }>;
  };
  /** LLM use by the agent (npm run token-report → agent_usage). Empty until it runs. */
  agent: AgentUsage;
  /** guardian:replay results (B). Empty when the replay was never run. */
  sim: {
    period: { from: number | null; to: number | null };
    count: number;
    timeline: SimItem[];
    byDay: Array<{ day: string; R1: number; R2: number; R3: number }>;
  };
};

/** tokens = newly processed (input + output, thinking included); cache = cached input re-read (much cheaper). */
export type TurnStats = { turns: number; medianTokens: number | null; medianCache: number | null; medianCost: number };

export type AgentUsage = {
  period: { from: number | null; to: number | null };
  calls: number;
  /** Newly processed tokens (input + output) and cached input, over all calls. */
  totalTokens: number;
  totalCache: number;
  totalCost: number;
  /** Failed LLM calls (recorded with 0 tokens) by cause. */
  failed: { count: number; byKind: Record<string, number> };
  /** Rule actions run through the Gateway: no LLM, 0 tokens. */
  gatewayRuns: number;
  /**
   * Per alert (one OpenClaw session, retries included), by rule. Only alerts
   * of the current design (the LLM writes a message; no tool calls).
   */
  alerts: Array<{ rule: string; count: number; medianTokens: number | null; medianCache: number | null; medianCost: number; medianCalls: number | null; totalCost: number }>;
  /**
   * Alerts from the first design, where the LLM that got the alert also ran
   * the action with tools (11/20~26): same numbers, all rules together.
   */
  toolAlerts: { count: number; medianTokens: number | null; medianCache: number | null; medianCost: number; medianCalls: number | null };
  /** Part of totalCost estimated from per-token prices (records OpenClaw had not priced). */
  estimatedCost: number;
  alertSessions: number;
  linkedAlerts: number;
  alertDays: number;
  /** Average alert cost on days that had alerts. */
  alertCostPerDay: number;
  chat: { turns: number; plain: TurnStats; withTools: TurnStats; tools: Array<{ tool: string; count: number }> };
};

export type SimItem = {
  rule: string;
  at: number;
  end: "executed" | "self_stopped" | "cancelled";
  cancelReason: string | null;
  rewarn: boolean;
};

const RULES = ["R1", "R2", "R2_REQUEST", "R3"] as const;

function runMode(mode: string | null): RunMode {
  return mode === "real" ? "real" : mode === "demo" ? "demo" : "test";
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function categoryRows(days: DayStats[]): CategoryRow[] {
  const acc = new Map<string, CategoryRow>();
  for (const d of days) {
    for (const [key, c] of Object.entries(d.byCategory)) {
      const row = acc.get(key) ?? { key, grp: c.grp, minutes: 0 };
      row.minutes += c.minutes;
      acc.set(key, row);
    }
  }
  return [...acc.values()].filter((r) => r.minutes > 0).sort((a, b) => b.minutes - a.minutes);
}

function baselineSet(db: Database.Database, cfg: GuardianConfig, dayStart: number, now: number): BaselineSet {
  const cached = getBaselineCached(dayStart);
  const baseline = cached ?? computeBaseline(cfg, recentDays(db, cfg, USER_ID, dayStart), dayStart, now);
  return baseline[dayTypeOf(dayStart)];
}

function productiveCurve(db: Database.Database, cfg: GuardianConfig, today: DayStats, now: number): Report["productive"] {
  const set = baselineSet(db, cfg, today.dayStart, now);
  const ratio = cfg.rules.R2.deficitRatio;
  const nowHour = new Date(now).getHours();
  const hours = dayHours(cfg.day.startHour);
  const reachedUpTo = hours.indexOf(nowHour);
  let sum = 0;
  const points: CurvePoint[] = hours.map((h, i) => {
    const usual = set.cumulativeAt[String(h)] ?? 0;
    const point: CurvePoint = { hour: h, usual, deficitLine: usual * ratio, today: i <= reachedUpTo ? sum : null };
    sum += today.productiveByHour[h] ?? 0;
    return point;
  });
  const usualNow = usualBy(set, cfg.day.startHour, now);
  return {
    dayType: today.dayType,
    baselineDays: set.days,
    deficitRatio: ratio,
    enoughRatio: cfg.rules.R2.enoughRatio,
    dailyMedian: set.dailyMedian,
    enoughLine: set.dailyMedian * cfg.rules.R2.enoughRatio,
    now: { at: now, today: today.minutes.productive, usual: usualNow, deficitLine: usualNow * ratio },
    points,
  };
}

type IvRow = {
  id: number; rule: string; status: string; decided_at: number; grace_until: number | null;
  executed_at: number | null; executed_by: string | null; cancel_reason: string | null;
  plan: string; outcome_grp: string | null; mode: string | null;
};

function parsePlan(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** R1 left entertainment / R2 started working during grace: the user stopped on their own. */
function selfStopped(rule: string, reason: string | null): boolean {
  return (rule === "R1" && reason === "user_left") || (rule === "R2" && reason === "user_started_productive");
}

function endOf(r: IvRow, plan: Record<string, unknown>): TimelineItem["end"] {
  if (r.status === "pending" || r.status === "paused") return "running";
  if (r.status === "executed") return plan["closedNowAt"] ? "closed_now" : "executed";
  return selfStopped(r.rule, r.cancel_reason) ? "self_stopped" : "cancelled";
}

function localDay(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

type PauseRecord = { since: number; until: number | null; source: string; endedAt: number | null };

function pauseNumbers(now: number): Report["acceptance"]["pauses"] {
  const hist = getState<PauseRecord[]>("pauseHistory") ?? [];
  let ms = 0;
  const bySource: Record<string, number> = {};
  for (const r of hist) {
    const end = Math.min(r.endedAt ?? r.until ?? now, now);
    if (end > r.since) ms += end - r.since;
    bySource[r.source] = (bySource[r.source] ?? 0) + 1;
  }
  return { count: hist.length, minutes: Math.round(ms / MINUTE_MS), bySource };
}

function interventionNumbers(db: Database.Database, cfg: GuardianConfig, now: number) {
  const rows = db.prepare(`
    SELECT id, rule, status, decided_at, grace_until, executed_at, executed_by, cancel_reason, plan, outcome_grp, mode
    FROM interventions ORDER BY decided_at
  `).all() as IvRow[];

  const countsByMode: Record<RunMode, number> = { test: 0, demo: 0, real: 0 };
  const timeline: TimelineItem[] = [];
  const byDayMap = new Map<string, Record<(typeof RULES)[number], number>>();
  const acc: Report["acceptance"] = {
    ended: 0, selfStopped: 0, closedNow: 0, enforced: 0, otherCancelled: 0,
    outcomeChecked: 0, outcomeChanged: 0, focusRequests: 0, rewarnings: 0,
    snoozes: { count: 0, minutes: 0 }, pauses: pauseNumbers(now),
  };
  const routes: Report["routes"] = { counts: { gateway: 0, agent: 0, fallback: 0 }, medianDelaySec: { gateway: null, fallback: null } };
  const delays: Record<"gateway" | "fallback", number[]> = { gateway: [], fallback: [] };

  for (const r of rows) {
    const plan = parsePlan(r.plan);
    const mode = runMode(r.mode);
    const rewarn = !!plan["rewarn"];
    const snoozed = typeof plan["snoozedMinutes"] === "number" ? plan["snoozedMinutes"] : null;
    const end = endOf(r, plan);
    countsByMode[mode]++;
    timeline.push({
      id: r.id, rule: r.rule, at: r.decided_at, end, status: r.status, executedBy: r.executed_by,
      cancelReason: r.cancel_reason, rewarn, snoozedMinutes: snoozed, outcomeGrp: r.outcome_grp, mode,
    });

    const day = localDay(dayStartOf(cfg, r.decided_at));
    const bucket = byDayMap.get(day) ?? { R1: 0, R2: 0, R2_REQUEST: 0, R3: 0 };
    if (r.rule in bucket) bucket[r.rule as (typeof RULES)[number]]++;
    byDayMap.set(day, bucket);

    if (r.rule === "R2_REQUEST") acc.focusRequests++;
    if (rewarn) acc.rewarnings++;
    if (snoozed !== null) {
      acc.snoozes.count++;
      acc.snoozes.minutes += snoozed;
    }

    const action = r.rule === "R1" || r.rule === "R2";
    if (action && !rewarn && end !== "running") {
      acc.ended++;
      if (end === "self_stopped") acc.selfStopped++;
      else if (end === "closed_now") acc.closedNow++;
      else if (end === "executed") acc.enforced++;
      else acc.otherCancelled++;
    }
    if (action && r.status === "executed" && r.outcome_grp) {
      acc.outcomeChecked++;
      const changed = r.rule === "R1" ? r.outcome_grp !== "entertainment" : r.outcome_grp === "productive";
      if (changed) acc.outcomeChanged++;
    }

    if (r.status === "executed" && (r.executed_by === "gateway" || r.executed_by === "agent" || r.executed_by === "fallback")) {
      routes.counts[r.executed_by]++;
      const by = r.executed_by;
      // Delay of the route itself: runs at the grace deadline, not the banner button.
      if ((by === "gateway" || by === "fallback") && r.grace_until && r.executed_at && !plan["closedNowAt"] && r.executed_at >= r.grace_until) {
        delays[by].push((r.executed_at - r.grace_until) / 1000);
      }
    }
  }
  routes.medianDelaySec.gateway = median(delays.gateway);
  routes.medianDelaySec.fallback = median(delays.fallback);

  const byDay = [...byDayMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, c]) => ({ day, ...c }));
  return {
    interventions: {
      period: { from: rows[0]?.decided_at ?? null, to: rows.at(-1)?.decided_at ?? null },
      countsByMode,
      timeline,
      byDay,
    },
    acceptance: acc,
    routes,
  };
}

function toolNumbers(db: Database.Database): Report["tools"] {
  const rows = db.prepare(`
    SELECT tool, caller, ok, COUNT(*) AS n FROM tool_calls GROUP BY tool, caller, ok
  `).all() as Array<{ tool: string; caller: string; ok: number; n: number }>;
  const map = new Map<string, { tool: string; agent: number; gateway: number; failed: number }>();
  for (const r of rows) {
    const t = map.get(r.tool) ?? { tool: r.tool, agent: 0, gateway: 0, failed: 0 };
    if (!r.ok) t.failed += r.n;
    else if (r.caller === "gateway") t.gateway += r.n;
    else t.agent += r.n;
    map.set(r.tool, t);
  }
  const since = (db.prepare("SELECT MIN(called_at) AS t FROM tool_calls").get() as { t: number | null }).t;
  const byTool = [...map.values()].sort((a, b) => b.agent + b.gateway + b.failed - (a.agent + a.gateway + a.failed));
  return { since, byTool };
}

type UsageRow = {
  at: number; kind: string; session: string; rule: string | null; intervention_id: number | null; turn_at: number | null;
  input: number; output: number; cache_read: number; cost: number; cost_estimated: number; ok: number; error_kind: string | null; tools: string | null;
};

function turnStats(groups: Array<{ tokens: number; cache: number; cost: number }>): TurnStats {
  return {
    turns: groups.length,
    medianTokens: median(groups.map((g) => g.tokens)),
    medianCache: median(groups.map((g) => g.cache)),
    medianCost: median(groups.map((g) => g.cost)) ?? 0,
  };
}

function agentNumbers(db: Database.Database, cfg: GuardianConfig, gatewayRuns: number): AgentUsage {
  const rows = db.prepare(`
    SELECT at, kind, session, rule, intervention_id, turn_at, input, output, cache_read, cost, cost_estimated, ok, error_kind, tools FROM agent_usage ORDER BY at
  `).all() as UsageRow[];
  const failed: Record<string, number> = {};
  let totalTokens = 0;
  let totalCache = 0;
  let totalCost = 0;
  let estimatedCost = 0;
  type AlertSession = { rule: string; tokens: number; cache: number; cost: number; at: number; linked: boolean; calls: number; tools: boolean };
  const alertSessions = new Map<string, AlertSession>();
  const turns = new Map<string, { tokens: number; cache: number; cost: number; tools: boolean }>();
  const toolCount: Record<string, number> = {};
  for (const r of rows) {
    const fresh = r.input + r.output;
    totalTokens += fresh;
    totalCache += r.cache_read;
    totalCost += r.cost;
    if (r.cost_estimated) estimatedCost += r.cost;
    if (!r.ok) failed[r.error_kind ?? "other"] = (failed[r.error_kind ?? "other"] ?? 0) + 1;
    if (r.kind === "alert") {
      const a = alertSessions.get(r.session) ?? { rule: r.rule ?? "unknown", tokens: 0, cache: 0, cost: 0, at: r.at, linked: false, calls: 0, tools: false };
      a.calls += 1;
      a.tools ||= !!r.tools;
      a.tokens += fresh;
      a.cache += r.cache_read;
      a.cost += r.cost;
      a.at = Math.min(a.at, r.at);
      a.linked ||= r.intervention_id !== null;
      alertSessions.set(r.session, a);
    } else {
      const key = `${r.session}|${r.turn_at ?? r.at}`;
      const t = turns.get(key) ?? { tokens: 0, cache: 0, cost: 0, tools: false };
      t.tokens += fresh;
      t.cache += r.cache_read;
      t.cost += r.cost;
      if (r.tools) {
        t.tools = true;
        for (const name of r.tools.split(",")) toolCount[name] = (toolCount[name] ?? 0) + 1;
      }
      turns.set(key, t);
    }
  }
  // Alerts that only failed (0 tokens) are left out of the per-alert medians.
  const answered = [...alertSessions.values()].filter((a) => a.tokens + a.cache > 0);
  const current = answered.filter((a) => !a.tools);
  const withTools = answered.filter((a) => a.tools);
  const byRule = new Map<string, AlertSession[]>();
  for (const a of current) byRule.set(a.rule, [...(byRule.get(a.rule) ?? []), a]);
  const ORDER = ["R1", "R2", "R3", "resume", "unknown"];
  const alerts = [...byRule.entries()]
    .sort(([x], [y]) => ORDER.indexOf(x) - ORDER.indexOf(y))
    .map(([rule, list]) => ({
      rule,
      count: list.length,
      medianTokens: median(list.map((a) => a.tokens)),
      medianCache: median(list.map((a) => a.cache)),
      medianCost: median(list.map((a) => a.cost)) ?? 0,
      medianCalls: median(list.map((a) => a.calls)),
      totalCost: list.reduce((s, a) => s + a.cost, 0),
    }));
  const costByDay = new Map<string, number>();
  for (const a of answered) {
    const day = localDay(dayStartOf(cfg, a.at));
    costByDay.set(day, (costByDay.get(day) ?? 0) + a.cost);
  }
  const answeredTurns = [...turns.values()].filter((t) => t.tokens + t.cache > 0);
  return {
    period: { from: rows[0]?.at ?? null, to: rows.at(-1)?.at ?? null },
    calls: rows.length,
    totalTokens,
    totalCache,
    totalCost,
    failed: { count: rows.filter((r) => !r.ok).length, byKind: failed },
    gatewayRuns,
    alerts,
    toolAlerts: {
      count: withTools.length,
      medianTokens: median(withTools.map((a) => a.tokens)),
      medianCache: median(withTools.map((a) => a.cache)),
      medianCost: median(withTools.map((a) => a.cost)) ?? 0,
      medianCalls: median(withTools.map((a) => a.calls)),
    },
    estimatedCost,
    alertSessions: alertSessions.size,
    linkedAlerts: [...alertSessions.values()].filter((a) => a.linked).length,
    alertDays: costByDay.size,
    alertCostPerDay: costByDay.size ? [...costByDay.values()].reduce((s, v) => s + v, 0) / costByDay.size : 0,
    chat: {
      turns: answeredTurns.length,
      plain: turnStats(answeredTurns.filter((t) => !t.tools)),
      withTools: turnStats(answeredTurns.filter((t) => t.tools)),
      tools: Object.entries(toolCount).sort((a, b) => b[1] - a[1]).map(([tool, count]) => ({ tool, count })),
    },
  };
}

function simNumbers(db: Database.Database, cfg: GuardianConfig): Report["sim"] {
  const rows = db.prepare(`
    SELECT rule, status, decided_at, cancel_reason, json_extract(plan, '$.rewarn') AS rewarn
    FROM sim_interventions ORDER BY decided_at
  `).all() as Array<{ rule: string; status: string; decided_at: number; cancel_reason: string | null; rewarn: number | null }>;
  const byDayMap = new Map<string, { R1: number; R2: number; R3: number }>();
  const timeline: SimItem[] = rows.map((r) => {
    const day = localDay(dayStartOf(cfg, r.decided_at));
    const b = byDayMap.get(day) ?? { R1: 0, R2: 0, R3: 0 };
    if (r.rule === "R1" || r.rule === "R2" || r.rule === "R3") b[r.rule]++;
    byDayMap.set(day, b);
    const end: SimItem["end"] = r.status === "executed" ? "executed" : selfStopped(r.rule, r.cancel_reason) ? "self_stopped" : "cancelled";
    return { rule: r.rule, at: r.decided_at, end, cancelReason: r.cancel_reason, rewarn: !!r.rewarn };
  });
  return {
    period: { from: rows[0]?.decided_at ?? null, to: rows.at(-1)?.decided_at ?? null },
    count: rows.length,
    timeline,
    byDay: [...byDayMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, c]) => ({ day, ...c })),
  };
}

export function buildReport(now = Date.now()): Report {
  const cfg = getConfig();
  const db = getDb();
  const todayStart = dayStartOf(cfg, now);
  const today = statsForDay(db, cfg, USER_ID, todayStart);
  const week: DayStats[] = [];
  for (let k = 6; k >= 0; k--) week.push(k === 0 ? today : statsForDay(db, cfg, USER_ID, shiftDays(todayStart, -k)));

  const ivs = interventionNumbers(db, cfg, now);
  const collector = db.prepare("SELECT updated_at AS t FROM collector_status WHERE id = 1").get() as { t: number } | undefined;
  const guardian = db.prepare("SELECT value, updated_at AS t FROM guardian_state WHERE key = 'guardianAlive'").get() as { value: string; t: number } | undefined;
  let guardianDemo: boolean | null = null;
  try {
    guardianDemo = guardian ? !!(JSON.parse(guardian.value) as { demo?: boolean }).demo : null;
  } catch { /* unreadable mark */ }
  return {
    generatedAt: now,
    demoConfig: cfg.demo.enabled,
    status: { collectorAt: collector?.t ?? null, guardianAt: guardian?.t ?? null, guardianDemo },
    today: { day: today.day, minutes: today.minutes, categories: categoryRows([today]) },
    week: {
      days: week.map((d) => ({ day: d.day, dayType: d.dayType, minutes: d.minutes, active: d.active, categories: categoryRows([d]) })),
      categories: categoryRows(week),
    },
    productive: productiveCurve(db, cfg, today, now),
    ...ivs,
    tools: toolNumbers(db),
    agent: agentNumbers(db, cfg, ivs.routes.counts.gateway),
    sim: simNumbers(db, cfg),
  };
}
