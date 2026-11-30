import { getDb } from "../db/schema.js";
import { getBaseline, usualBy } from "./baseline.js";
import { getConfig } from "./config.js";
import { dayTypeOf } from "./history.js";
import { activeInterventions, getIntervention, type Rule } from "./interventions.js";
import { MINUTE_MS } from "./minute.js";
import { pauseStatus } from "./pause.js";
import { getState } from "./state.js";
import { computeContext, USER_ID } from "./tracker.js";

// Read-only answers for the chat tools explain_intervention and
// get_today_summary. Only numbers, times and fixed words leave this file:
// no URLs, titles, app names or file paths (the R2 workspace stays out).

const CANCEL_REASONS: Record<string, string> = {
  user_left: "R1 유예 중 오락을 떠나 마감까지 돌아오지 않음",
  user_started_productive: "R2 유예 중 생산 작업을 시작함",
  superseded_by_R2: "R2가 발동해 R1을 대신함",
  superseded_by_request: "대화로 켠 생산 모드(start_focus_now)가 R1을 대신함",
  guardian_paused: "개입 일시 정지로 취소됨",
  expired_while_asleep: "PC 절전 중에 마감이 지남",
  expired_while_down: "guardian이 꺼진 동안 마감이 지남",
  collector_down: "수집기가 멈춰 판단할 수 없었음",
  execution_failed: "실행 실패 (브라우저 확장 미연결 등)",
};

function clock(ms: number | null | undefined): string | null {
  if (!ms) return null;
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Fixed wording per rule, so an answer about the wrong intervention is easy to spot. */
const RULE_INFO: Record<Rule, { ruleName: string; action: string }> = {
  R1: { ruleName: "R1 오락 연속", action: "오락 탭 정리" },
  R2: { ruleName: "R2 생산 부족", action: "생산 모드 (오락 탭 정리, 브라우저 외 창 최소화, 작업 창 열기)" },
  R2_REQUEST: { ruleName: "대화로 켠 생산 모드", action: "생산 모드 (오락 탭 정리, 브라우저 외 창 최소화, 작업 창 열기)" },
  R3: { ruleName: "R3 소비 과다", action: "디스코드 제안만 (창은 건드리지 않음)" },
};

/**
 * Why one intervention fired and how it ended. The id is required: the caller
 * takes it from an earlier tool result or get_intervention, so nothing here
 * guesses which intervention was meant.
 */
export function explainIntervention(id: number, now: number): Record<string, unknown> | null {
  const it = getIntervention(id);
  if (!it) return null;
  const cfg = getConfig();
  const p = it.plan;
  const secondsLeft = it.status === "pending" ? Math.max(0, Math.round(((it.graceUntil ?? now) - now) / 1000))
    : it.status === "paused" ? Math.round((it.pausedRemaining ?? 0) / 1000)
    : null;
  // Cancel times are only kept where a rest period counts from them.
  const endedAt = it.executedAt
    ?? (it.status === "cancelled" ? (num(p["cancelledAt"]) ?? (it.cancelReason === "user_left" ? num(p.cancelAt) : null)) : null);

  let why: Record<string, unknown>;
  if (p["rewarn"]) {
    why = {
      kind: "rewarning",
      previous: num(p["previous"]),
      previousEnd: p["previousEnd"] === "executed" ? "executed" : p["previousEnd"] === "user_left" ? "user_left" : p["previousEnd"] === "user_started_productive" ? "user_started_productive" : null,
      restMinutes: it.rule === "R1" ? cfg.rules.R1.reopenWindowMinutes : cfg.rules.R2.cooldownMinutes,
      ...(it.rule === "R2" ? { productive: num(p["productive"]), usualByThen: num(p["target"]), threshold: num(p["threshold"]) } : {}),
    };
  } else if (it.rule === "R1") {
    why = { kind: "entertainment_streak", streakMinutes: num(p["streakMinutes"]), threshold: num(p["threshold"]), night: !!p["night"] };
  } else if (it.rule === "R2") {
    why = {
      kind: "productive_shortfall",
      productive: num(p["productive"]),
      usualByThen: num(p["target"]),
      threshold: num(p["threshold"]),
      deficitRatio: cfg.rules.R2.deficitRatio,
      dayType: p["dayType"] === "weekend" ? "weekend" : p["dayType"] === "weekday" ? "weekday" : null,
      baselineDays: num(p["baselineDays"]),
      forced: !!p["forced"],
    };
  } else if (it.rule === "R2_REQUEST") {
    why = { kind: "user_request", supersededR1: num(p["supersededR1"]) };
  } else {
    why = { kind: "consumption", consumptionMinutes: num(p["consumptionMinutes"]), threshold: cfg.rules.R3.thresholdMinutes, count: num(p["count"]) };
  }

  return {
    id: it.id,
    rule: it.rule,
    ...RULE_INFO[it.rule],
    status: it.status,
    decidedAt: clock(it.decidedAt),
    secondsLeft,
    endedAt: clock(endedAt),
    executedBy: it.executedBy,
    cancelReason: it.cancelReason,
    cancelReasonText: it.cancelReason ? (CANCEL_REASONS[it.cancelReason] ?? null) : null,
    why,
    snooze: p.snoozedAt ? { at: clock(p.snoozedAt), minutes: p.snoozedMinutes ?? null, by: p.snoozedBy ?? null } : null,
    closedNowFromBanner: !!p.closedNowAt,
    outcomeAfter10Min: it.outcomeGrp,
  };
}

type Row = { rule: string; status: string; executed_by: string | null; rewarn: number | null; snoozed: number | null };

/** Today's (from the day start hour) activity and interventions. */
export function todaySummary(now: number): Record<string, unknown> {
  const cfg = getConfig();
  const db = getDb();
  // Every minute before the current one is judged (the guardian's minute tick).
  const end = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  const ctx = computeContext(db, cfg, end, true);
  const t = ctx.today;

  // Categories are fixed values from config; anything else is reported as "other".
  const known = new Set(Object.keys(cfg.groups.mapping));
  const counts: Record<string, number> = {};
  const catRows = db.prepare(`
    SELECT category, COUNT(*) AS n FROM activity_minutes
    WHERE minute_start >= ? AND minute_start < ? AND grp != 'idle' GROUP BY category
  `).all(ctx.dayStart, end) as Array<{ category: string | null; n: number }>;
  for (const r of catRows) {
    const key = r.category && known.has(r.category) ? r.category : "other";
    counts[key] = (counts[key] ?? 0) + r.n;
  }
  const byCategory = Object.fromEntries(Object.entries(counts).sort(([x], [y]) => x.localeCompare(y)));

  const set = getBaseline(db, cfg, USER_ID, ctx.dayStart, now)[dayTypeOf(ctx.dayStart)];
  const usualByNow = Math.round(usualBy(set, cfg.day.startHour, end));
  const r2 = cfg.rules.R2;

  const rows = db.prepare(`
    SELECT rule, status, executed_by, json_extract(plan, '$.rewarn') AS rewarn, json_extract(plan, '$.snoozedMinutes') AS snoozed
    FROM interventions WHERE decided_at >= ? AND decided_at <= ?
  `).all(ctx.dayStart, now) as Row[];
  const byRule: Record<string, { total: number; executed: number; cancelled: number }> = {};
  for (const rule of ["R1", "R2", "R2_REQUEST", "R3"]) byRule[rule] = { total: 0, executed: 0, cancelled: 0 };
  const executedBy: Record<string, number> = { gateway: 0, agent: 0, fallback: 0, message: 0 };
  let rewarnings = 0;
  let snoozes = 0;
  let snoozedMinutes = 0;
  for (const r of rows) {
    const b = byRule[r.rule];
    if (!b) continue;
    b.total++;
    if (r.status === "executed") b.executed++;
    if (r.status === "cancelled") b.cancelled++;
    if (r.status === "executed" && r.executed_by && r.executed_by in executedBy) executedBy[r.executed_by]!++;
    if (r.rewarn) rewarnings++;
    if (r.snoozed) {
      snoozes++;
      snoozedMinutes += r.snoozed;
    }
  }

  const pause = pauseStatus(now);
  return {
    day: { from: clock(ctx.dayStart), until: clock(end) },
    minutes: {
      productive: t.productive, entertainment: t.entertainment, leisure: t.leisure,
      neutral: t.neutral, unclassified: t.unclassified, idle: t.idle,
    },
    byCategory,
    entertainmentStreakMinutes: ctx.streakMinutes,
    consumption: { minutes: t.consumption, r3Threshold: cfg.rules.R3.thresholdMinutes },
    productiveVsUsual: {
      productive: t.productive,
      usualByNow,
      ratio: usualByNow > 0 ? Math.round((t.productive / usualByNow) * 100) / 100 : null,
      r2Threshold: Math.round(r2.deficitRatio * usualByNow),
      baselineDays: set.days,
      doneForToday: getState<number>("r2DoneDay") === ctx.dayStart,
    },
    interventions: {
      byRule,
      executedBy,
      rewarnings,
      snoozes: { count: snoozes, minutes: snoozedMinutes },
      active: activeInterventions().map((it) => ({
        id: it.id,
        rule: it.rule,
        status: it.status,
        secondsLeft: it.status === "pending" ? Math.max(0, Math.round(((it.graceUntil ?? now) - now) / 1000)) : Math.round((it.pausedRemaining ?? 0) / 1000),
      })),
    },
    pause: { paused: pause.paused, until: pause.paused ? (pause.until ? clock(pause.until) : "manual") : null },
  };
}
