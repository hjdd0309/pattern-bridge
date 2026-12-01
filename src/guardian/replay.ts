import type Database from "better-sqlite3";
import { computeBaseline, usualBy, type BaselineSet } from "./baseline.js";
import type { GuardianConfig } from "./config.js";
import { groupOf, isExercise, isLockApp, type MinuteGroup } from "./groups.js";
import { dayTypeOf, shiftDays, statsForDay, type DayStats } from "./history.js";
import { MINUTE_MS } from "./minute.js";
import { dayStartOf } from "./tracker.js";

// Replay: what R1/R2/R3 WOULD have done on the days before the guardian ran.
//
// Shown on the dashboard as "simulation", never mixed into the real
// interventions. Same config values as the live rules (normal, not demo) and
// the same decisions, minute by minute:
//   - minutes are rebuilt from window_focus the way the R2 baseline rebuilds
//     past days (history.ts): a window lasts until the next one, at most 5
//     minutes; each minute takes the group it spent the most time in; a minute
//     with no window is idle. (Older history has no input or tab events.)
//   - R1: streak, night threshold, grace that pauses while away from
//     entertainment and is cancelled at the original deadline, rest period
//     with one re-warning.
//   - R2: baseline from the 30 days before each day, deficit / enough ratios,
//     not while productive/idle/exercising, grace cancelled by productive work,
//     rest period with one re-warning, R2 outranks R1.
//   - R3: threshold, then every repeatMinutes while consuming.
// Assumptions, since nobody saw these interventions:
//   - the recorded activity goes on unchanged after an action (the tabs it
//     would have closed stay open in the data), so R1 can repeat after its rest:
//     the counts are an upper bound for someone who ignores every intervention.
//   - no pauses, snoozes or "close now"; the collector is always up.

export type SimIntervention = {
  rule: "R1" | "R2" | "R3";
  status: "executed" | "cancelled";
  decidedAt: number;
  endedAt: number;
  cancelReason: string | null;
  plan: Record<string, unknown>;
};

type Minute = { grp: MinuteGroup; category: string | null; subcategory: string | null };

const IDLE_GAP_MS = 5 * MINUTE_MS;

/** Minute → what it was mostly spent on, from window_focus in [from, to). Missing minutes are idle. */
export function rebuildMinutes(db: Database.Database, cfg: GuardianConfig, userId: string, from: number, to: number): Map<number, Minute> {
  const rows = db.prepare(`
    SELECT metadata, occurred_at FROM user_events
    WHERE user_id = ? AND action = 'window_focus' AND occurred_at >= ? AND occurred_at < ?
    ORDER BY occurred_at
  `).all(userId, from - IDLE_GAP_MS, to) as Array<{ metadata: string; occurred_at: number }>;

  // Per minute: ms spent per (group, category, subcategory).
  const spent = new Map<number, Map<string, { m: Minute; ms: number }>>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const next = rows[i + 1]?.occurred_at ?? to;
    const segFrom = Math.max(row.occurred_at, from);
    const segTo = Math.min(next, row.occurred_at + IDLE_GAP_MS, to);
    if (segTo <= segFrom) continue;
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(row.metadata) as Record<string, unknown>;
    } catch { /* unreadable row: unclassified */ }
    const category = typeof meta["category"] === "string" ? meta["category"] : null;
    const subcategory = typeof meta["subcategory"] === "string" ? meta["subcategory"] : null;
    const app = typeof meta["app"] === "string" ? meta["app"] : null;
    const m: Minute = { grp: isLockApp(cfg, app) ? "idle" : groupOf(cfg, category), category, subcategory };
    const key = `${m.grp}|${category}|${subcategory}`;
    for (let t = segFrom; t < segTo; ) {
      const minute = Math.floor(t / MINUTE_MS) * MINUTE_MS;
      const end = Math.min(segTo, minute + MINUTE_MS);
      const bucket = spent.get(minute) ?? new Map<string, { m: Minute; ms: number }>();
      const slot = bucket.get(key) ?? { m, ms: 0 };
      slot.ms += end - t;
      bucket.set(key, slot);
      spent.set(minute, bucket);
      t = end;
    }
  }
  const out = new Map<number, Minute>();
  for (const [minute, bucket] of spent) {
    let best: { m: Minute; ms: number } | null = null;
    for (const slot of bucket.values()) if (!best || slot.ms > best.ms) best = slot;
    if (best) out.set(minute, best.m);
  }
  return out;
}

function inHourRange(hour: number, start: number, end: number): boolean {
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

type Active = {
  rule: "R1" | "R2";
  decidedAt: number;
  remainingMs: number;
  paused: boolean;
  /** R1: a paused R1 is cancelled once this passes. */
  cancelAt: number;
  rewarn: boolean;
  previous: number | null;
  plan: Record<string, unknown>;
};

/**
 * Simulates the rules over [from, to) (minute-aligned) and returns what they
 * would have decided, oldest first. Pure: reads events, writes nothing.
 */
export function simulate(db: Database.Database, cfg: GuardianConfig, userId: string, from: number, to: number): SimIntervention[] {
  const r1 = cfg.rules.R1;
  const r2 = cfg.rules.R2;
  const r3 = cfg.rules.R3;
  const minutes = rebuildMinutes(db, cfg, userId, from, to);
  const out: SimIntervention[] = [];

  // Day stats for baselines, computed once per day.
  const dayCache = new Map<number, DayStats>();
  const statsOf = (dayStart: number) => {
    let s = dayCache.get(dayStart);
    if (!s) {
      s = statsForDay(db, cfg, userId, dayStart);
      dayCache.set(dayStart, s);
    }
    return s;
  };
  const baselineOf = (dayStart: number): BaselineSet => {
    const days: DayStats[] = [];
    for (let k = 1; k <= r2.baselineDays; k++) days.push(statsOf(shiftDays(dayStart, -k)));
    return computeBaseline(cfg, days, dayStart, dayStart)[dayTypeOf(dayStart)];
  };

  // Streak (same as tracker.computeStreak, kept incrementally).
  let streak = 0;
  let productiveRun = 0;
  let nonEntertainmentRun = 0;
  // Today.
  let dayStart = -1;
  let today = { productive: 0, consumption: 0 };
  let baseline: BaselineSet | null = null;
  let r2Done = false;
  let r3State = null as { lastSentAt: number; count: number } | null;
  // Interventions.
  let active: Active | null = null;
  let lastR1: { index: number; endedAt: number; rewarned: boolean } | null = null;
  let lastR2: { index: number; endedAt: number; rewarned: boolean } | null = null;

  const finish = (a: Active, status: "executed" | "cancelled", endedAt: number, cancelReason: string | null) => {
    out.push({
      rule: a.rule, status, decidedAt: a.decidedAt, endedAt, cancelReason,
      plan: { ...a.plan, ...(a.rewarn ? { rewarn: true, previous: a.previous } : {}) },
    });
    const index = out.length - 1;
    if (a.rewarn) {
      const prev = a.rule === "R1" ? lastR1 : lastR2;
      if (prev) prev.rewarned = true;
      return;
    }
    // Which ends start a rest period (interventions.latestEndedR1/R2).
    if (a.rule === "R1" && (status === "executed" || cancelReason === "user_left")) lastR1 = { index, endedAt, rewarned: false };
    if (a.rule === "R2" && (status === "executed" || cancelReason === "user_started_productive")) lastR2 = { index, endedAt, rewarned: false };
  };

  const start = (rule: "R1" | "R2", at: number, graceSeconds: number, plan: Record<string, unknown>, rewarnOf: number | null) => {
    active = {
      rule, decidedAt: at, remainingMs: graceSeconds * 1000, paused: false, cancelAt: at + graceSeconds * 1000,
      rewarn: rewarnOf !== null, previous: rewarnOf, plan,
    };
  };

  for (let m = from; m < to; m += MINUTE_MS) {
    const end = m + MINUTE_MS; // the guardian judges a minute when it ends
    const cur: Minute = minutes.get(m) ?? { grp: "idle", category: null, subcategory: null };

    // New guardian day.
    const ds = dayStartOf(cfg, m);
    if (ds !== dayStart) {
      dayStart = ds;
      today = { productive: 0, consumption: 0 };
      baseline = baselineOf(ds);
      r2Done = false;
      r3State = null;
    }
    if (cur.grp === "productive") today.productive++;
    if (cur.grp === "entertainment" || (cur.grp === "leisure" && !isExercise(cfg, cur.category))) today.consumption++;

    if (cur.grp === "entertainment") {
      streak++;
      productiveRun = 0;
      nonEntertainmentRun = 0;
    } else {
      nonEntertainmentRun++;
      productiveRun = cur.grp === "productive" || isExercise(cfg, cur.category) ? productiveRun + 1 : 0;
      if (productiveRun >= cfg.streak.resetProductiveMinutes || nonEntertainmentRun >= cfg.streak.resetNonEntertainmentMinutes) streak = 0;
    }

    // 1. Running grace (manager.doStep), on the minute that just ended.
    const a = active as Active | null;
    if (a) {
      if (a.rule === "R2") {
        if (cur.grp === "productive") {
          finish(a, "cancelled", end, "user_started_productive");
          active = null;
        } else {
          a.remainingMs -= MINUTE_MS;
          if (a.remainingMs <= 0) {
            finish(a, "executed", end, null);
            active = null;
          }
        }
      } else {
        // R1: away from entertainment pauses it; a paused R1 is cancelled once
        // the original deadline passes, even if the user comes back after it.
        if (!a.paused && cur.grp !== "entertainment") a.paused = true;
        else if (a.paused && end < a.cancelAt && cur.grp === "entertainment") a.paused = false;
        if (a.paused) {
          if (end >= a.cancelAt) {
            finish(a, "cancelled", a.cancelAt, "user_left");
            active = null;
          }
        } else {
          a.remainingMs -= MINUTE_MS;
          if (a.remainingMs <= 0) {
            finish(a, "executed", end, null);
            active = null;
          }
        }
      }
    }

    // 2. Rules (rules.evaluateRules): R2, then R1, then R3.
    const night = inHourRange(new Date(end).getHours(), r1.nightStartHour, r1.nightEndHour);

    // R2
    const running = active as Active | null;
    if (running?.rule !== "R2" && !isExercise(cfg, cur.category) && !r2Done && cur.grp !== "productive" && cur.grp !== "idle" && baseline) {
      if (today.productive >= r2.enoughRatio * baseline.dailyMedian) {
        r2Done = true;
      } else {
        const target = Math.round(usualBy(baseline, cfg.day.startHour, end));
        const threshold = r2.deficitRatio * target;
        if (today.productive < threshold) {
          let rewarnOf: number | null = null;
          let blocked = false;
          const last = lastR2 as { index: number; endedAt: number; rewarned: boolean } | null;
          if (last && end - last.endedAt < r2.cooldownMinutes * MINUTE_MS) {
            if (m < last.endedAt || last.rewarned) blocked = true;
            else rewarnOf = last.index;
          }
          if (!blocked) {
            if (running?.rule === "R1") finish(running, "cancelled", end, "superseded_by_R2");
            start("R2", end, rewarnOf !== null ? r2.rewarnGraceSeconds : r2.graceSeconds, {
              target, threshold, productive: today.productive, dayType: dayTypeOf(ds), baselineDays: baseline.days,
            }, rewarnOf);
          }
        }
      }
    }

    // R1
    if (cur.grp === "entertainment" && !active) {
      const last = lastR1 as { index: number; endedAt: number; rewarned: boolean } | null;
      if (last && end - last.endedAt < r1.reopenWindowMinutes * MINUTE_MS) {
        if (m >= last.endedAt && !last.rewarned) {
          start("R1", end, r1.reopenGraceSeconds, { streakMinutes: streak }, last.index);
        }
      } else {
        const threshold = night ? r1.nightMinutes : r1.dayMinutes;
        if (streak >= threshold) start("R1", end, r1.graceSeconds, { streakMinutes: streak, threshold, night }, null);
      }
    }

    // R3
    if (today.consumption >= r3.thresholdMinutes) {
      const consuming = cur.grp === "entertainment" || (cur.grp === "leisure" && !isExercise(cfg, cur.category));
      if (!r3State || (end - r3State.lastSentAt >= r3.repeatMinutes * MINUTE_MS && consuming)) {
        const count = (r3State?.count ?? 0) + 1;
        r3State = { lastSentAt: end, count };
        out.push({ rule: "R3", status: "executed", decidedAt: end, endedAt: end, cancelReason: null, plan: { consumptionMinutes: today.consumption, count } });
      }
    }
  }
  // Whatever is still in grace at the end of the range is dropped.
  return out.sort((x, y) => x.decidedAt - y.decidedAt);
}

/** Replaces sim_interventions with a fresh simulation. Returns how many were stored. */
export function storeSimulation(db: Database.Database, list: SimIntervention[]): number {
  const insert = db.prepare(`
    INSERT INTO sim_interventions (rule, status, decided_at, ended_at, cancel_reason, plan) VALUES (?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    db.prepare("DELETE FROM sim_interventions").run();
    for (const s of list) insert.run(s.rule, s.status, s.decidedAt, s.endedAt, s.cancelReason, JSON.stringify(s.plan));
  })();
  return list.length;
}

/**
 * The range to replay: from the first recorded day up to the moment the
 * guardian started judging (its first activity_minutes row or intervention),
 * so simulated and real interventions never cover the same time.
 */
export function replayRange(db: Database.Database, cfg: GuardianConfig, userId: string, now: number): { from: number; to: number } | null {
  const first = (db.prepare("SELECT MIN(occurred_at) AS t FROM user_events WHERE user_id = ? AND action = 'window_focus'").get(userId) as { t: number | null }).t;
  if (first === null) return null;
  const guardianStart = Math.min(
    (db.prepare("SELECT MIN(minute_start) AS t FROM activity_minutes").get() as { t: number | null }).t ?? Infinity,
    (db.prepare("SELECT MIN(decided_at) AS t FROM interventions").get() as { t: number | null }).t ?? Infinity,
    now,
  );
  const from = dayStartOf(cfg, first);
  const to = Math.floor(guardianStart / MINUTE_MS) * MINUTE_MS;
  return to > from ? { from, to } : null;
}
