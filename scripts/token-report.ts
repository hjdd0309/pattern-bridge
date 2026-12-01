/**
 * Copies the agent's LLM token usage from OpenClaw's records into agent_usage
 * (see src/guardian/token-usage.ts) and prints the numbers.
 *
 * Reads OpenClaw's agent database without writing to it; safe while OpenClaw
 * runs. Re-running rebuilds agent_usage from scratch, so past alerts and chats
 * are always included. Path: OPENCLAW_AGENT_DB, or ~/.openclaw/agents/main/agent/openclaw-agent.sqlite.
 *
 * Usage: npm run token-report
 */
import { config } from "../config/config.js";
import { getDb } from "../src/db/schema.js";
import { buildReport } from "../src/guardian/report.js";
import { matchAlerts, readOpenClawUsage, storeUsage } from "../src/guardian/token-usage.js";

const db = getDb();
const calls = readOpenClawUsage(config.openclaw.agentDbPath);
const links = matchAlerts(db, calls);
storeUsage(db, calls, links);

const a = buildReport().agent;
const usd = (v: number) => `$${v.toFixed(4)}`;
const n = (v: number | null) => (v === null ? "-" : Math.round(v).toLocaleString("en-US"));
const date = (t: number | null) => (t ? new Date(t).toLocaleString("ko-KR") : "-");
const RULE: Record<string, string> = { R1: "R1 알림", R2: "R2 알림", R3: "R3 알림", resume: "정지 끝 알림", unknown: "규칙 미상 알림" };

console.log(`\n■ 에이전트 LLM 사용 (${date(a.period.from)} ~ ${date(a.period.to)})`);
console.log(
  `  LLM 호출 ${a.calls}번 (실패 ${a.failed.count}번, 모두 0토큰) · 새로 처리 ${n(a.totalTokens)}토큰 + 캐시 ${n(a.totalCache)}토큰 · ${usd(a.totalCost)}` +
    (a.estimatedCost > 0 ? ` (그중 ${usd(a.estimatedCost)}는 단가로 추정)` : ""),
);
console.log("\n  1건당 (중앙값). 토큰 = 새로 처리한 입력+출력(생각 포함), 캐시 = 다시 읽은 입력(단가가 훨씬 쌈)");
const t = a.toolAlerts;
console.table([
  { 경로: "규칙 실행 (gateway, LLM 없음)", 건수: a.gatewayRuns, 호출: 0, 토큰: 0, 캐시: 0, 비용: usd(0) },
  ...a.alerts.map((x) => ({ 경로: RULE[x.rule] ?? x.rule, 건수: x.count, 호출: n(x.medianCalls), 토큰: n(x.medianTokens), 캐시: n(x.medianCache), 비용: usd(x.medianCost) })),
  ...(t.count ? [{ 경로: "알림 (이전 방식: LLM이 도구로 실행)", 건수: t.count, 호출: n(t.medianCalls), 토큰: n(t.medianTokens), 캐시: n(t.medianCache), 비용: usd(t.medianCost) }] : []),
  { 경로: "대화 1턴 (도구 안 씀)", 건수: a.chat.plain.turns, 호출: "", 토큰: n(a.chat.plain.medianTokens), 캐시: n(a.chat.plain.medianCache), 비용: usd(a.chat.plain.medianCost) },
  { 경로: "대화 1턴 (도구 씀)", 건수: a.chat.withTools.turns, 호출: "", 토큰: n(a.chat.withTools.medianTokens), 캐시: n(a.chat.withTools.medianCache), 비용: usd(a.chat.withTools.medianCost) },
]);
console.log(`  알림이 있던 날 하루 평균 알림 비용: ${usd(a.alertCostPerDay)} (${a.alertDays}일)`);
console.log(`  실패: ${Object.entries(a.failed.byKind).map(([k, v]) => `${k} ${v}`).join(", ") || "없음"}`);
if (a.chat.tools.length) console.log(`  대화에서 부른 도구: ${a.chat.tools.map((x) => `${x.tool} ${x.count}`).join(", ")}`);
console.log(`  개입 기록과 짝지은 알림 ${a.linkedAlerts}건 / 알림 세션 ${a.alertSessions}건`);
