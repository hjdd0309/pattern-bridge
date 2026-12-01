/**
 * Prints the dashboard numbers in the terminal (same source as npm run ui).
 *
 * Usage: npm run guardian:report [-- --json] [-- --with-sim]
 *
 * --with-sim also prints the replay (npm run guardian:replay) per day.
 *
 * Read-only: safe to run while the guardian is running.
 */
import { buildReport, type Report } from "../src/guardian/report.js";

const GROUP: Record<string, string> = {
  productive: "생산", entertainment: "오락", leisure: "여가", neutral: "중립", unclassified: "미분류", idle: "미사용",
};
const MODE: Record<string, string> = { test: "테스트 기간", demo: "데모 모드", real: "실사용" };

const r: Report = buildReport();

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(r, null, 2));
  process.exit(0);
}

const hm = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}시간 ${Math.round(m % 60)}분` : `${Math.round(m)}분`);
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "-");
const sec = (v: number | null) => (v === null ? "-" : `${Math.round(v * 10) / 10}초`);
const date = (t: number | null) => (t ? new Date(t).toLocaleString("ko-KR") : "-");
const title = (s: string) => console.log(`\n■ ${s}`);

title(`오늘 (${r.today.day}) 그룹별 시간`);
console.table(Object.fromEntries(Object.entries(r.today.minutes).map(([g, m]) => [GROUP[g] ?? g, hm(m)])));
console.table(r.today.categories.slice(0, 10).map((c) => ({ 그룹: GROUP[c.grp] ?? c.grp, 카테고리: c.key, 시간: hm(c.minutes) })));

title("최근 7일 그룹별 시간");
console.table(r.week.days.map((d) => ({
  날짜: d.day, 구분: d.dayType === "weekday" ? "평일" : "주말",
  생산: hm(d.minutes.productive), 오락: hm(d.minutes.entertainment), 여가: hm(d.minutes.leisure),
  중립: hm(d.minutes.neutral), 미분류: hm(d.minutes.unclassified),
})));

const p = r.productive;
title(`평소 대비 생산 시간 (${p.dayType === "weekday" ? "평일" : "주말"} 기준선 ${p.baselineDays}일)`);
console.log(`  지금까지 ${hm(p.now.today)} / 평소 이 시각 ${hm(p.now.usual)} (${pct(p.now.today, p.now.usual)}), R2 경고선 ${hm(p.now.deficitLine)}, 하루 완료선 ${hm(p.enoughLine)}`);

const iv = r.interventions;
title(`개입 (${date(iv.period.from)} ~ ${date(iv.period.to)})`);
console.log("  " + Object.entries(iv.countsByMode).map(([m, n]) => `${MODE[m]} ${n}건`).join(", "));
console.table(iv.byDay);

const a = r.acceptance;
title("수용성");
console.log(`  R1·R2 끝난 개입 ${a.ended}건: 스스로 그만둠 ${a.selfStopped} (${pct(a.selfStopped, a.ended)}), 배너 '지금 닫기' ${a.closedNow} (${pct(a.closedNow, a.ended)}), 강제 실행 ${a.enforced} (${pct(a.enforced, a.ended)}), 기타 취소 ${a.otherCancelled}`);
console.log(`  실행 10분 뒤 행동이 바뀜 ${a.outcomeChanged}/${a.outcomeChecked} (${pct(a.outcomeChanged, a.outcomeChecked)}), 직접 요청한 생산 모드 ${a.focusRequests}건`);
console.log(`  회피 신호: 미룸 ${a.snoozes.count}번 (${a.snoozes.minutes}분), 일시 정지 ${a.pauses.count}번 (${hm(a.pauses.minutes)}), 쉬는 시간 중 다시 경고 ${a.rewarnings}번`);

const ro = r.routes;
const total = ro.counts.gateway + ro.counts.agent + ro.counts.fallback;
title("실행 경로");
console.log(`  gateway ${ro.counts.gateway} (${pct(ro.counts.gateway, total)}), agent ${ro.counts.agent} (${pct(ro.counts.agent, total)}), fallback ${ro.counts.fallback} (${pct(ro.counts.fallback, total)})`);
console.log(`  유예 마감 → 실행 지연 중앙값: gateway ${sec(ro.medianDelaySec.gateway)}, fallback ${sec(ro.medianDelaySec.fallback)}`);

title(`도구 호출 (기록 시작 ${date(r.tools.since)})`);
if (r.tools.byTool.length) console.table(r.tools.byTool);
else console.log("  아직 기록 없음");

if (process.argv.includes("--with-sim")) {
  title(`시뮬레이션 (리플레이, ${date(r.sim.period.from)} ~ ${date(r.sim.period.to)})`);
  if (r.sim.count === 0) console.log("  없음: npm run guardian:replay 먼저 실행");
  else {
    const ends: Record<string, number> = {};
    for (const s of r.sim.timeline) {
      const k = `${s.rule}${s.rewarn ? " 다시 경고" : ""} ${s.end}`;
      ends[k] = (ends[k] ?? 0) + 1;
    }
    console.table(ends);
    console.log(`  ${r.sim.byDay.length}일 동안 ${r.sim.count}건 (하루 평균 ${(r.sim.count / Math.max(1, r.sim.byDay.length)).toFixed(1)}건, 개입이 있었던 날 기준)`);
  }
}
