/**
 * Simulates what R1/R2/R3 would have done on the days before the guardian
 * ran, and stores it in sim_interventions for the dashboard ("A+B" view).
 * See src/guardian/replay.ts for how and under which assumptions.
 *
 * Always uses the normal rule values: GUARDIAN_DEMO is ignored here.
 * Re-running replaces the previous simulation; real interventions are never touched.
 *
 * Usage: npm run guardian:replay
 */
delete process.env["GUARDIAN_DEMO"];

const { getDb } = await import("../src/db/schema.js");
const { loadConfig } = await import("../src/guardian/config.js");
const { replayRange, simulate, storeSimulation } = await import("../src/guardian/replay.js");
const { USER_ID } = await import("../src/guardian/tracker.js");

const cfg = loadConfig();
if (cfg.demo.enabled) {
  console.error("demo.enabled is true in config/intervention.json: set it to false so the replay uses the normal values");
  process.exit(1);
}
const db = getDb();
const range = replayRange(db, cfg, USER_ID, Date.now());
if (!range) {
  console.log("nothing to replay: no history before the guardian started");
  process.exit(0);
}
const fmt = (t: number) => new Date(t).toLocaleString("ko-KR");
console.log(`replaying ${fmt(range.from)} ~ ${fmt(range.to)} ...`);
const t0 = Date.now();
const list = simulate(db, cfg, USER_ID, range.from, range.to);
storeSimulation(db, list);

const summary: Record<string, Record<string, number>> = {};
for (const s of list) {
  const key = s.plan["rewarn"] ? `${s.rule} (다시 경고)` : s.rule;
  const row = (summary[key] ??= {});
  const end = s.status === "executed" ? "executed" : s.cancelReason ?? "cancelled";
  row[end] = (row[end] ?? 0) + 1;
}
console.table(summary);
console.log(`stored ${list.length} simulated interventions in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
