'use strict';

// Draws the dashboard from one report (src/guardian/report.ts). Charts are
// plain SVG. Colors come from styles.css tokens; hatching marks what is not
// real yet (simulation, what is left to a goal).

const NS = 'http://www.w3.org/2000/svg';
const css = getComputedStyle(document.documentElement);
const C = (name) => css.getPropertyValue(name).trim();

const GROUPS = [
  { key: 'productive', label: '생산', color: C('--productive') },
  { key: 'entertainment', label: '오락', color: C('--entertainment') },
  { key: 'leisure', label: '여가', color: C('--leisure') },
  { key: 'neutral', label: '중립', color: C('--neutral') },
  { key: 'unclassified', label: '미분류', color: C('--unclassified') },
];
const GROUP = Object.fromEntries(GROUPS.map((g) => [g.key, g]));

const RULES = [
  { key: 'R1', label: 'R1 오락 연속', short: 'R1', color: C('--entertainment') },
  { key: 'R2', label: 'R2 생산 부족', short: 'R2', color: C('--productive') },
  { key: 'R2_REQUEST', label: '직접 요청', short: '요청', color: C('--request') },
  { key: 'R3', label: 'R3 소비 과다', short: 'R3', color: C('--leisure') },
];
const RULE = Object.fromEntries(RULES.map((r) => [r.key, r]));

const CATEGORY = {
  work: '업무', study: '공부', sns: 'SNS', communication: '소통', system: '시스템', shopping: '쇼핑',
  finance: '금융', search: '검색', 'search/wiki': '위키', 'search/app-store': '앱 스토어', exercise: '운동',
  leisure: '여가', 'leisure/movie': '영화·OTT', 'leisure/music': '음악', entertainment: '오락',
  'entertainment/video': '영상', 'entertainment/shortform': '쇼츠', 'entertainment/stream': '방송',
  'entertainment/webtoon': '웹툰', 'entertainment/game': '게임', 'entertainment/community': '커뮤니티',
  other: '기타',
};

const CANCEL = {
  superseded_by_R2: 'R2가 대신함', superseded_by_request: '직접 요청이 대신함', guardian_paused: '일시 정지로 취소',
  expired_while_asleep: '절전 중 마감', expired_while_down: 'guardian 꺼진 동안 마감', collector_down: '수집기 멈춤',
  execution_failed: '실행 실패', test: '테스트',
};
const MODE = { test: '테스트 기간', demo: '데모 모드', real: '실사용' };

let report = null;
let selectedDay = null;
let dataset = 'A';

// ── helpers ──────────────────────────────────────────────────────────────

function el(parent, tag, attrs = {}, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  parent.appendChild(e);
  return e;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function swatch(color, hatched) {
  const s = h('span', 'sw');
  s.style.background = hatched ? `repeating-linear-gradient(45deg, ${color} 0 2px, transparent 2px 5px)` : color;
  if (hatched) s.style.boxShadow = `inset 0 0 0 1px ${color}`;
  return s;
}
const hm = (m) => {
  m = Math.round(m);
  if (m < 60) return `${m}분`;
  return m % 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m / 60}시간`;
};
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : null);
const pad = (n) => String(n).padStart(2, '0');
const md = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
const mdhm = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];
const dayLabel = (key) => { const d = new Date(`${key}T12:00:00`); return `${d.getMonth() + 1}/${d.getDate()} ${WEEKDAY[d.getDay()]}`; };

// One hatch pattern per color, made on demand.
const hatches = new Map();
function hatch(color) {
  if (hatches.has(color)) return `url(#${hatches.get(color)})`;
  const id = `hatch-${hatches.size}`;
  const defs = document.querySelector('svg.defs defs');
  const p = el(defs, 'pattern', { id, width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  el(p, 'rect', { width: 6, height: 6, fill: '#ffffff' });
  el(p, 'line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: color, 'stroke-width': 3 });
  hatches.set(color, id);
  return `url(#${id})`;
}

// Bar segment with 4px rounded data-end on top, square at the baseline.
function topRounded(parent, x, y, w, hgt, r, attrs) {
  r = Math.min(r, hgt, w / 2);
  const d = `M${x},${y + hgt} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + hgt} Z`;
  return el(parent, 'path', { d, ...attrs });
}

const tip = document.getElementById('tip');
function showTip(evt, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  const pad = 14;
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  const r = tip.getBoundingClientRect();
  if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 8) y = evt.clientY - r.height - pad;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
function hideTip() { tip.hidden = true; }
const tipRow = (color, label, value, hatched) =>
  `<div class="row"><span class="sw" style="background:${hatched ? `repeating-linear-gradient(45deg, ${color} 0 2px, transparent 2px 5px)` : color}"></span>${label} <b>${value}</b></div>`;

function legend(node, items) {
  clear(node);
  for (const it of items) {
    const s = h('span');
    if (it.line) {
      const l = h('span', 'sw');
      l.style.height = '2px';
      l.style.width = '16px';
      l.style.borderRadius = '1px';
      l.style.background = it.color;
      s.append(l);
    } else s.append(swatch(it.color, it.hatched));
    s.append(it.label);
    node.append(s);
  }
}

function niceMax(v, steps = 4) {
  if (v <= 0) return steps;
  const raw = v / steps;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = [1, 2, 2.5, 5, 10].find((k) => k * mag >= raw) * mag;
  return n * steps;
}

// ── 분석 ────────────────────────────────────────────────────────────────

function renderToday(r) {
  const p = r.productive;
  const ratio = pct(p.now.today, p.now.usual);
  document.getElementById('todayLabel').textContent =
    `${dayLabel(r.today.day)} · ${p.dayType === 'weekday' ? '평일' : '주말'} 기준선 ${p.baselineDays}일`;
  document.getElementById('todayProductive').textContent = hm(p.now.today);
  document.getElementById('todayUsual').textContent = `평소 이 시각 ${hm(p.now.usual)} · R2 경고선 ${hm(p.now.deficitLine)}`;
  document.getElementById('todayRatio').textContent = ratio === null ? '기준선 없음' : `평소의 ${ratio}% ${ratio >= 100 ? '↗' : '↘'}`;

  const ul = document.getElementById('todayGroups');
  clear(ul);
  for (const g of GROUPS.slice(1)) {
    const li = h('li');
    const k = h('span', 'k');
    k.append(swatch(g.color), g.label);
    li.append(k, h('span', 'v', hm(r.today.minutes[g.key])));
    ul.append(li);
  }
}

function renderGauge(r) {
  const svg = document.getElementById('gauge');
  clear(svg);
  const p = r.productive;
  const goal = p.enoughLine;
  const v = goal > 0 ? Math.min(1, p.now.today / goal) : 0;
  const cx = 160, cy = 160, R = 120, W = 34;
  const at = (f) => [cx - R * Math.cos(Math.PI * f), cy - R * Math.sin(Math.PI * f)];
  const arc = (f0, f1) => {
    const [x0, y0] = at(f0);
    const [x1, y1] = at(f1);
    return `M${x0},${y0} A${R},${R} 0 0 1 ${x1},${y1}`;
  };
  const dark = C('--card-dark');
  if (v < 1) el(svg, 'path', { d: arc(Math.max(v, 0) + (v > 0 ? 0.04 : 0), 1), fill: 'none', stroke: hatch('#3f8a47'), 'stroke-width': W, 'stroke-linecap': 'round' });
  if (v > 0) el(svg, 'path', { d: arc(0, v), fill: 'none', stroke: dark, 'stroke-width': W, 'stroke-linecap': 'round' });
  if (v > 0 && v < 1) {
    const [mx, my] = at(v + 0.02);
    el(svg, 'circle', { cx: mx, cy: my, r: 6, fill: C('--entertainment'), stroke: C('--mint-tile'), 'stroke-width': 2 });
  }
  el(svg, 'text', { x: cx, y: cy - 22, 'text-anchor': 'middle', 'font-size': 30, 'font-weight': 650, fill: dark }, goal > 0 ? `${Math.round(v * 100)}%` : '-');
  el(svg, 'text', { x: cx, y: cy + 4, 'text-anchor': 'middle', 'font-size': 12.5, fill: '#2c3a2b' }, goal > 0 ? `${hm(p.now.today)} / ${hm(goal)}` : '기준선 없음');

  document.getElementById('gaugeNote').textContent = goal <= 0
    ? '아직 기준선이 없어요'
    : p.now.today >= goal
      ? `하루 완료선(평소 하루의 ${Math.round(p.enoughRatio * 100)}%)을 넘겨서 오늘 R2는 더 걸리지 않아요`
      : `완료선 ${hm(goal)}(평소 하루의 ${Math.round(p.enoughRatio * 100)}%)까지 ${hm(goal - p.now.today)} 남음 · 빗금이 남은 부분`;
}

function renderWeek(r) {
  const svg = document.getElementById('weekChart');
  clear(svg);
  legend(document.getElementById('weekLegend'), GROUPS);
  const W = 640, H = 260, L = 44, R = 8, T = 20, B = 40;
  const days = r.week.days;
  const totals = days.map((d) => GROUPS.reduce((s, g) => s + d.minutes[g.key], 0));
  const max = niceMax(Math.max(60, ...totals) / 60) * 60;
  const y = (m) => T + (H - T - B) * (1 - m / max);
  for (let i = 0; i <= 4; i++) {
    const m = (max / 4) * i;
    el(svg, 'line', { x1: L, x2: W - R, y1: y(m), y2: y(m), stroke: i === 0 ? C('--axis') : C('--grid'), 'stroke-width': 1 });
    el(svg, 'text', { x: L - 8, y: y(m) + 4, 'text-anchor': 'end', 'font-size': 11, fill: C('--ink-2') }, `${Math.round(m / 60)}h`);
  }
  const slot = (W - L - R) / days.length;
  const bw = 24;
  days.forEach((d, i) => {
    const x = L + slot * i + (slot - bw) / 2;
    const sel = d.day === selectedDay;
    if (sel) el(svg, 'rect', { x: L + slot * i + 6, y: T - 12, width: slot - 12, height: H - T - B + 12, rx: 14, class: 'col-hover' });
    let acc = 0;
    const segs = GROUPS.filter((g) => d.minutes[g.key] > 0);
    segs.forEach((g, j) => {
      const m = d.minutes[g.key];
      const y0 = y(acc + m);
      const hgt = y(acc) - y0 - (j > 0 ? 2 : 0); // 2px surface gap between segments
      const attrs = { fill: g.color };
      if (j === segs.length - 1) topRounded(svg, x, y0, bw, Math.max(hgt, 1), 4, attrs);
      else el(svg, 'rect', { x, y: y0, width: bw, height: Math.max(hgt, 1), ...attrs });
      acc += m;
    });
    if (totals[i] > 0) el(svg, 'text', { x: x + bw / 2, y: y(totals[i]) - 6, 'text-anchor': 'middle', 'font-size': 11, fill: C('--ink-2') }, hm(totals[i]).replace('시간 ', 'h ').replace('시간', 'h').replace('분', 'm'));
    el(svg, 'text', { x: x + bw / 2, y: H - B + 18, 'text-anchor': 'middle', 'font-size': 11.5, 'font-weight': sel ? 700 : 400, fill: sel ? C('--ink') : C('--ink-2') }, dayLabel(d.day));
    const hit = el(svg, 'rect', { x: L + slot * i, y: T - 12, width: slot, height: H - T, class: 'hit' });
    hit.addEventListener('mousemove', (e) => showTip(e, `<b>${dayLabel(d.day)}</b> · 합계 ${hm(totals[i])}<br>` +
      GROUPS.map((g) => tipRow(g.color, g.label, hm(d.minutes[g.key]))).join('')));
    hit.addEventListener('mouseleave', hideTip);
    hit.addEventListener('click', () => { selectedDay = d.day; renderWeek(r); renderCategories(r); });
  });
}

function renderCategories(r) {
  const day = r.week.days.find((d) => d.day === selectedDay) ?? r.week.days.at(-1);
  document.getElementById('catDay').textContent = `${dayLabel(day.day)}${day.day === r.today.day ? ' (오늘)' : ''} · PC 사용 ${hm(day.active)}`;
  const ul = document.getElementById('catList');
  clear(ul);
  const rows = day.categories;
  if (rows.length === 0) { ul.append(h('li', 'muted', '기록 없음')); return; }
  const max = Math.max(...rows.map((c) => c.minutes));
  for (const g of GROUPS) {
    const inGroup = rows.filter((c) => c.grp === g.key);
    if (inGroup.length === 0) continue;
    ul.append(h('li', 'grp', `${g.label} ${hm(inGroup.reduce((s, c) => s + c.minutes, 0))}`));
    for (const c of inGroup.slice(0, 5)) {
      const li = h('li');
      const name = h('span', 'name');
      name.append(swatch(g.color), CATEGORY[c.key] ?? c.key);
      const track = h('span', 'track');
      const fill = h('span', 'fill');
      fill.style.display = 'block';
      fill.style.width = `${Math.max(2, (c.minutes / max) * 100)}%`;
      fill.style.background = g.color;
      track.append(fill);
      li.append(name, track, h('span', 'val', hm(c.minutes)));
      ul.append(li);
    }
  }
}

function renderCurve(r) {
  const svg = document.getElementById('curveChart');
  clear(svg);
  const p = r.productive;
  const ink = C('--ink');
  const ink2 = C('--ink-2');
  const mint = C('--productive');
  legend(document.getElementById('curveLegend'), [
    { label: '오늘 누적', color: mint, line: true },
    { label: '평소 (같은 요일 유형 중앙값)', color: ink, line: true },
    { label: `R2 경고선 (평소의 ${Math.round(p.deficitRatio * 100)}%)`, color: C('--entertainment'), line: true },
    { label: '하루 완료선', color: ink2, line: true },
  ]);
  document.getElementById('curveNote').textContent =
    `오늘 누적이 경고선 아래로 내려가고 생산 중이 아니면 R2가 걸려요 · 하루 완료선을 넘으면 그날 R2 끝`;

  const W = 1040, H = 280, L = 52, R = 120, T = 16, B = 34;
  const pts = p.points;
  const n = pts.length; // 24 hours in day order; x = hours since the day start
  const startHour = pts[0].hour;
  const max = niceMax(Math.max(60, p.dailyMedian, p.now.today, ...pts.map((q) => q.usual)) / 60) * 60;
  const x = (i) => L + ((W - L - R) * i) / n;
  const y = (m) => T + (H - T - B) * (1 - m / max);
  for (let i = 0; i <= 4; i++) {
    const m = (max / 4) * i;
    el(svg, 'line', { x1: L, x2: W - R, y1: y(m), y2: y(m), stroke: i === 0 ? C('--axis') : C('--grid'), 'stroke-width': 1 });
    el(svg, 'text', { x: L - 8, y: y(m) + 4, 'text-anchor': 'end', 'font-size': 11, fill: ink2 }, `${(m / 60).toFixed(m % 60 ? 1 : 0)}h`);
  }
  for (let i = 0; i <= n; i += 2) {
    el(svg, 'text', { x: x(i), y: H - B + 18, 'text-anchor': 'middle', 'font-size': 11, fill: ink2 }, `${(startHour + i) % 24}시`);
  }
  // usual includes the end of the day (daily median)
  const usualPts = pts.map((q, i) => [x(i), y(q.usual)]).concat([[x(n), y(p.dailyMedian)]]);
  const line = (list) => list.map(([a, b], i) => `${i ? 'L' : 'M'}${a},${b}`).join(' ');

  // completion line
  el(svg, 'line', { x1: L, x2: W - R, y1: y(p.enoughLine), y2: y(p.enoughLine), stroke: ink2, 'stroke-width': 1 });
  el(svg, 'text', { x: W - R + 8, y: y(p.enoughLine) + 4, 'font-size': 11.5, fill: ink2 }, `완료선 ${hm(p.enoughLine)}`);
  // deficit line
  const defPts = usualPts.map(([a, b], i) => [a, y((i < n ? pts[i].usual : p.dailyMedian) * p.deficitRatio)]);
  el(svg, 'path', { d: line(defPts), fill: 'none', stroke: C('--entertainment'), 'stroke-width': 2, 'stroke-linejoin': 'round' });
  el(svg, 'text', { x: W - R + 8, y: defPts.at(-1)[1] + 4, 'font-size': 11.5, fill: ink2 }, '경고선');
  // usual
  el(svg, 'path', { d: line(usualPts), fill: 'none', stroke: ink, 'stroke-width': 2, 'stroke-linejoin': 'round' });
  el(svg, 'text', { x: W - R + 8, y: usualPts.at(-1)[1] + 4, 'font-size': 11.5, fill: ink2 }, `평소 ${hm(p.dailyMedian)}`);

  // today, up to now
  const nowD = new Date(p.now.at);
  const sinceStart = ((nowD.getHours() - startHour + 24) % 24) + nowD.getMinutes() / 60;
  const todayPts = pts.map((q, i) => (q.today === null ? null : [x(i), y(q.today)])).filter(Boolean);
  todayPts.push([x(sinceStart), y(p.now.today)]);
  const area = `${line(todayPts)} L${todayPts.at(-1)[0]},${y(0)} L${todayPts[0][0]},${y(0)} Z`;
  el(svg, 'path', { d: area, fill: mint, opacity: 0.12 });
  el(svg, 'path', { d: line(todayPts), fill: 'none', stroke: mint, 'stroke-width': 2.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  const [nx, ny] = todayPts.at(-1);
  el(svg, 'circle', { cx: nx, cy: ny, r: 6, fill: mint, stroke: '#ffffff', 'stroke-width': 2 });
  el(svg, 'text', { x: nx, y: ny - 12, 'text-anchor': 'middle', 'font-size': 12, 'font-weight': 650, fill: ink }, `지금 ${hm(p.now.today)}`);

  // crosshair + tooltip
  const cross = el(svg, 'line', { y1: T, y2: H - B, stroke: C('--axis'), 'stroke-width': 1, visibility: 'hidden' });
  const hit = el(svg, 'rect', { x: L, y: T, width: W - L - R, height: H - T - B, class: 'hit' });
  hit.addEventListener('mousemove', (e) => {
    const box = svg.getBoundingClientRect();
    const sx = ((e.clientX - box.left) / box.width) * W;
    const i = Math.max(0, Math.min(n - 1, Math.round(((sx - L) / (W - L - R)) * n)));
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    const q = pts[i];
    showTip(e, `<b>${q.hour}시까지</b><br>` +
      (q.today !== null ? tipRow(mint, '오늘', hm(q.today)) : '') +
      tipRow(ink, '평소', hm(q.usual)) + tipRow(C('--entertainment'), '경고선', hm(q.deficitLine)));
  });
  hit.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
}

// ── 개입 ────────────────────────────────────────────────────────────────

function segBar(svgId, parts) {
  const svg = document.getElementById(svgId);
  clear(svg);
  const total = parts.reduce((s, p) => s + p.value, 0);
  const W = 300, H = 26;
  el(svg, 'rect', { x: 0, y: 4, width: W, height: H, rx: 13, fill: 'rgba(255,255,255,0.55)' });
  if (total === 0) return;
  let acc = 0;
  const live = parts.filter((p) => p.value > 0);
  live.forEach((p, i) => {
    const w = (p.value / total) * W;
    const gap = i < live.length - 1 ? 2 : 0;
    const seg = el(svg, 'rect', { x: acc, y: 4, width: Math.max(w - gap, 1), height: H, fill: p.fill });
    seg.addEventListener('mousemove', (e) => showTip(e, `${p.label} <b>${p.value}건 (${pct(p.value, total)}%)</b>`));
    seg.addEventListener('mouseleave', hideTip);
    acc += w;
  });
  // round the ends with a clip
  const id = `${svgId}-clip`;
  const defs = el(svg, 'defs');
  const cp = el(defs, 'clipPath', { id });
  el(cp, 'rect', { x: 0, y: 4, width: W, height: H, rx: 13 });
  for (const node of svg.querySelectorAll('rect:not(defs rect)')) node.setAttribute('clip-path', `url(#${id})`);
}

function renderInterventionTiles(r) {
  const a = r.acceptance;
  const dark = C('--card-dark');
  const accepted = a.selfStopped + a.closedNow;
  const rate = pct(accepted, a.ended);
  document.getElementById('acceptRate').textContent = rate === null ? '-' : `${rate}%`;
  segBar('acceptBar', [
    { label: '스스로 그만둠', value: a.selfStopped, fill: dark },
    { label: "'지금 닫기'", value: a.closedNow, fill: '#4b5a49' },
    { label: '강제 실행', value: a.enforced, fill: hatch(dark) },
    { label: '기타 취소', value: a.otherCancelled, fill: '#ffffff' },
  ]);
  document.getElementById('acceptNote').textContent =
    `끝난 R1·R2 ${a.ended}건 · 스스로 ${a.selfStopped} · 지금 닫기 ${a.closedNow} · 강제 ${a.enforced} · 기타 ${a.otherCancelled} (실측)`;

  const ro = r.routes.counts;
  const total = ro.gateway + ro.agent + ro.fallback;
  const viaAgent = pct(ro.gateway + ro.agent, total);
  document.getElementById('routeRate').textContent = viaAgent === null ? '-' : `${viaAgent}%`;
  segBar('routeBar', [
    { label: 'gateway (규칙 → OpenClaw)', value: ro.gateway, fill: dark },
    { label: 'agent (디스코드 대화)', value: ro.agent, fill: '#4b4a63' },
    { label: 'fallback (직접 실행)', value: ro.fallback, fill: hatch(dark) },
  ]);
  const sec = (v) => (v === null ? '-' : `${Math.round(v * 10) / 10}초`);
  document.getElementById('routeNote').textContent =
    `gateway ${ro.gateway} · agent ${ro.agent} · fallback ${ro.fallback} · 마감→실행 gateway ${sec(r.routes.medianDelaySec.gateway)}, fallback ${sec(r.routes.medianDelaySec.fallback)}`;
}

function renderCounts(r) {
  const withSim = dataset === 'AB';
  const real = r.interventions.timeline;
  const sim = withSim ? r.sim.timeline : [];
  const count = (list, rule) => list.filter((x) => x.rule === rule).length;
  document.getElementById('ivTotal').textContent = `${real.length + sim.length}건`;
  const from = withSim && r.sim.period.from ? r.sim.period.from : r.interventions.period.from;
  document.getElementById('ivPeriod').textContent = from
    ? `${md(from)} ~ ${md(r.generatedAt)} · 실측 ${real.length}건${withSim ? ` + 시뮬레이션 ${sim.length}건` : ''}`
    : '아직 기록 없음';
  const ul = document.getElementById('ivRules');
  clear(ul);
  for (const rule of RULES) {
    const li = h('li');
    const k = h('span', 'k');
    k.append(swatch(rule.color), rule.label);
    const n = count(real, rule.key) + count(sim, rule.key);
    li.append(k, h('span', 'v', `${n}`));
    ul.append(li);
  }
  const m = r.interventions.countsByMode;
  if (dataset === 'AB' && r.sim.count === 0) {
    document.getElementById('datasetNote').textContent = '시뮬레이션 기록이 없어요. 터미널에서 npm run guardian:replay를 실행한 뒤 새로고침하세요';
    return;
  }
  document.getElementById('datasetNote').textContent = withSim
    ? `실측(${MODE.test} ${m.test} · ${MODE.demo} ${m.demo} · ${MODE.real} ${m.real}) + guardian을 켜기 전 기록에 같은 규칙을 적용한 시뮬레이션(빗금). 시뮬레이션은 개입을 모두 무시했다고 가정한 상한이에요`
    : `이 PC에서 실제로 일어난 개입 · ${MODE.test} ${m.test} · ${MODE.demo} ${m.demo} · ${MODE.real} ${m.real}`;
}

function dayKeyOf(t) { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

// Monday of the week containing a YYYY-MM-DD day.
function weekStart(key) {
  const d = new Date(`${key}T12:00:00`);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return dayKeyOf(d.getTime());
}

function renderByDay(r) {
  const svg = document.getElementById('byDayChart');
  clear(svg);
  const withSim = dataset === 'AB' && r.sim.count > 0;
  legend(document.getElementById('byDayLegend'), [
    ...RULES.map((x) => ({ label: x.label, color: x.color })),
    ...(withSim ? [{ label: '시뮬레이션 (빗금)', color: C('--ink-2'), hatched: true }] : []),
  ]);
  const real = new Map(r.interventions.byDay.map((d) => [d.day, d]));
  const sim = new Map(withSim ? r.sim.byDay.map((d) => [d.day, d]) : []);
  const keys = [...real.keys(), ...sim.keys()].sort();
  if (keys.length === 0) { el(svg, 'text', { x: 20, y: 40, fill: C('--ink-2') }, '아직 개입이 없어요'); return; }

  // Continuous calendar from the first day with data to today; by week when long.
  const days = [];
  const last = new Date(`${dayKeyOf(r.generatedAt)}T12:00:00`);
  for (let d = new Date(`${keys[0]}T12:00:00`); d <= last; d.setDate(d.getDate() + 1)) days.push(dayKeyOf(d.getTime()));
  const weekly = days.length > 31;
  const add = (into, from) => { if (from) for (const x of RULES) into[x.key] += from[x.key] ?? 0; };
  const zero = () => ({ R1: 0, R2: 0, R2_REQUEST: 0, R3: 0 });
  const cols = [];
  for (const k of days) {
    const key = weekly ? weekStart(k) : k;
    let col = cols.at(-1);
    if (!col || col.key !== key) {
      col = { key, first: k, last: k, real: zero(), sim: zero(), hasSim: false };
      cols.push(col);
    }
    col.last = k;
    add(col.real, real.get(k));
    if (sim.has(k)) { add(col.sim, sim.get(k)); col.hasSim = true; }
  }
  const colLabel = (c) => (weekly ? md(new Date(`${c.first}T12:00:00`).getTime()) : dayLabel(c.key));
  const colTitle = (c) => (weekly ? `${dayLabel(c.first)} ~ ${dayLabel(c.last)} (주)` : dayLabel(c.key));
  document.getElementById('byDayNote').textContent =
    `${dayLabel(days[0])} ~ ${dayLabel(days.at(-1))} · ${weekly ? '주 단위 합계' : '하루 단위 (새벽 5시 기준)'}${withSim ? ' · 회색 바탕은 시뮬레이션 기간' : ''}`;

  const W = 1040, H = 260, L = 40, R = 10, T = 22, B = 36;
  const sum = (o) => RULES.reduce((s, x) => s + o[x.key], 0);
  const max = niceMax(Math.max(4, ...cols.map((c) => sum(c.real) + sum(c.sim))));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const slot = (W - L - R) / cols.length;
  const bw = Math.max(3, Math.min(24, slot - 6));

  if (withSim) {
    const lastSim = cols.map((c) => c.hasSim).lastIndexOf(true);
    el(svg, 'rect', { x: L, y: T - 18, width: slot * (lastSim + 1), height: H - T - B + 18, rx: 12, fill: C('--card-soft') });
    el(svg, 'text', { x: L + 10, y: T - 4, 'font-size': 11.5, fill: C('--ink-2') }, '시뮬레이션 (리플레이)');
    el(svg, 'text', { x: W - R - 6, y: T - 4, 'text-anchor': 'end', 'font-size': 11.5, fill: C('--ink-2') }, '실측');
  }
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    el(svg, 'line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: i === 0 ? C('--axis') : C('--grid'), 'stroke-width': 1 });
    el(svg, 'text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end', 'font-size': 11, fill: C('--ink-2') }, `${v}`);
  }
  const labelEvery = Math.ceil(cols.length / 14);
  cols.forEach((c, i) => {
    const x = L + slot * i + (slot - bw) / 2;
    const segs = [];
    for (const rule of RULES) {
      if (c.sim[rule.key]) segs.push({ rule, v: c.sim[rule.key], sim: true });
      if (c.real[rule.key]) segs.push({ rule, v: c.real[rule.key], sim: false });
    }
    let acc = 0;
    segs.forEach((g, j) => {
      const y0 = y(acc + g.v);
      const hgt = y(acc) - y0 - (j > 0 ? 2 : 0);
      const attrs = { fill: g.sim ? hatch(g.rule.color) : g.rule.color };
      if (j === segs.length - 1) topRounded(svg, x, y0, bw, Math.max(hgt, 1), Math.min(4, bw / 2), attrs);
      else el(svg, 'rect', { x, y: y0, width: bw, height: Math.max(hgt, 1), ...attrs });
      acc += g.v;
    });
    if (cols.length <= 16 && acc > 0) el(svg, 'text', { x: x + bw / 2, y: y(acc) - 6, 'text-anchor': 'middle', 'font-size': 11, fill: C('--ink-2') }, `${acc}`);
    if (i % labelEvery === 0) el(svg, 'text', { x: x + bw / 2, y: H - B + 18, 'text-anchor': 'middle', 'font-size': 11, fill: C('--ink-2') }, colLabel(c));
    const hit = el(svg, 'rect', { x: L + slot * i, y: T, width: slot, height: H - T - B, class: 'hit' });
    hit.addEventListener('mousemove', (e) => {
      const rows = segs.length ? segs.map((g) => tipRow(g.rule.color, `${g.rule.label}${g.sim ? ' (시뮬레이션)' : ''}`, `${g.v}건`, g.sim)).join('') : '개입 없음';
      showTip(e, `<b>${colTitle(c)}</b><br>${rows}`);
    });
    hit.addEventListener('mouseleave', hideTip);
  });
}

// ── 에이전트 LLM 사용 (npm run token-report) ─────────────────────────────

const ERROR_KIND = { overloaded: 'Gemini 과부하', network: '인터넷 끊김', api_error: 'API 오류·한도', other: '기타' };
const compact = (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}K` : `${Math.round(v)}`);
const usd = (v) => `$${v.toFixed(4)}`;

function renderAgent(r) {
  const a = r.agent;
  const svg = document.getElementById('agentChart');
  clear(svg);
  const ink = C('--card-dark');
  legend(document.getElementById('agentLegend'), [
    { label: '새로 처리한 토큰 (입력+출력)', color: ink },
    { label: '캐시로 다시 읽은 입력 (단가 약 1/10)', color: ink, hatched: true },
  ]);
  if (a.calls === 0) {
    document.getElementById('agentNote').textContent = '아직 집계 전이에요. 터미널에서 npm run token-report를 실행한 뒤 새로고침하세요';
    document.getElementById('agentCost').textContent = '-';
    clear(document.getElementById('agentStats'));
    document.getElementById('agentPeriod').textContent = '';
    return;
  }
  document.getElementById('agentNote').textContent = '중앙값 · 규칙 실행은 LLM을 거치지 않아 0토큰 · 이전 방식은 알림을 받은 LLM이 도구로 실행하던 때(11/20~26)';
  const RULE_LABEL = { R1: 'R1 알림', R2: 'R2 알림', R3: 'R3 알림', resume: '정지 끝 알림', unknown: '규칙 미상 알림' };
  const rows = [
    { label: '규칙 실행 (gateway)', n: a.gatewayRuns, tokens: 0, cache: 0, cost: 0, zero: true },
    ...a.alerts.map((x) => ({ label: RULE_LABEL[x.rule] ?? x.rule, n: x.count, tokens: x.medianTokens ?? 0, cache: x.medianCache ?? 0, cost: x.medianCost })),
    ...(a.toolAlerts.count ? [{ label: '알림 (이전 방식)', n: a.toolAlerts.count, tokens: a.toolAlerts.medianTokens ?? 0, cache: a.toolAlerts.medianCache ?? 0, cost: a.toolAlerts.medianCost, calls: a.toolAlerts.medianCalls }] : []),
    { label: '대화 1턴 (도구 안 씀)', n: a.chat.plain.turns, tokens: a.chat.plain.medianTokens ?? 0, cache: a.chat.plain.medianCache ?? 0, cost: a.chat.plain.medianCost },
    { label: '대화 1턴 (도구 씀)', n: a.chat.withTools.turns, tokens: a.chat.withTools.medianTokens ?? 0, cache: a.chat.withTools.medianCache ?? 0, cost: a.chat.withTools.medianCost },
  ];
  const W = 640, L = 150, R = 150, rowH = 36, T = 6;
  svg.setAttribute('viewBox', `0 0 ${W} ${T + rows.length * rowH}`);
  const max = Math.max(1, ...rows.map((x) => x.tokens + x.cache));
  const xs = (v) => ((W - L - R) * v) / max;
  rows.forEach((row, i) => {
    const y = T + i * rowH;
    const bh = 16, by = y + (rowH - bh) / 2;
    el(svg, 'text', { x: L - 10, y: by + 12, 'text-anchor': 'end', 'font-size': 12.5, fill: C('--ink') }, row.label);
    el(svg, 'rect', { x: L, y: by, width: W - L - R, height: bh, rx: 4, fill: C('--card-soft') });
    const wf = xs(row.tokens), wc = xs(row.cache);
    if (wf > 0) el(svg, 'rect', { x: L, y: by, width: Math.max(wf - (wc > 0 ? 2 : 0), 2), height: bh, rx: 4, fill: ink });
    if (wc > 0) el(svg, 'rect', { x: L + wf, y: by, width: wc, height: bh, rx: 4, fill: hatch(ink) });
    const value = row.zero ? '0 · LLM 없음' : `${compact(row.tokens)}${row.cache ? ` + 캐시 ${compact(row.cache)}` : ''} · ${usd(row.cost)}`;
    el(svg, 'text', { x: W - R + 10, y: by + 12, 'font-size': 12, fill: C('--ink-2') }, value);
    const hit = el(svg, 'rect', { x: 0, y, width: W, height: rowH, class: 'hit' });
    hit.addEventListener('mousemove', (e) => showTip(e, `<b>${row.label}</b> · ${row.n}건<br>새로 처리 ${Math.round(row.tokens).toLocaleString()}토큰<br>캐시 ${Math.round(row.cache).toLocaleString()}토큰<br>비용 ${usd(row.cost)}${row.calls ? `<br>LLM 호출 ${row.calls}번` : ''}`));
    hit.addEventListener('mouseleave', hideTip);
  });

  document.getElementById('agentPeriod').textContent = `${md(a.period.from)} ~ ${md(a.period.to)} · Gemini · OpenClaw 기록 기준`;
  document.getElementById('agentCost').textContent = `$${a.totalCost.toFixed(2)}`;
  const ul = document.getElementById('agentStats');
  clear(ul);
  const stat = (k, v) => { const li = h('li'); li.append(h('span', 'k', k), h('span', 'v', v)); ul.append(li); };
  stat('LLM 호출', `${a.calls}번`);
  stat('실패 (0토큰)', `${a.failed.count}번 · ${pct(a.failed.count, a.calls)}%`);
  stat('알림 있던 날 하루 평균', usd(a.alertCostPerDay));
  stat('단가로 추정한 비용', usd(a.estimatedCost));
  const kinds = Object.entries(a.failed.byKind).map(([k, v]) => `${ERROR_KIND[k] ?? k} ${v}`).join(' · ');
  if (kinds) { const li = h('li'); li.style.gridColumn = '1 / -1'; li.append(h('span', 'k', `실패 원인: ${kinds}`)); ul.append(li); }
  const note = h('li'); note.style.gridColumn = '1 / -1'; note.append(h('span', 'k', '임베딩 호출은 기록에 없어 빠져요')); ul.append(note);
}

function endText(it) {
  if (it.end === 'running') return '진행 중';
  if (it.end === 'closed_now') return "배너에서 '지금 닫기'";
  if (it.end === 'self_stopped') return it.rule === 'R1' ? '유예 중 오락을 떠남 (스스로 그만둠)' : '유예 중 작업 시작 (스스로 그만둠)';
  if (it.end === 'executed') {
    if (it.rule === 'R3') return '디스코드로 제안';
    const what = it.rule === 'R1' ? '오락 탭 정리' : '생산 모드 실행';
    return `${what} · ${it.executedBy ?? ''}`;
  }
  return CANCEL[it.cancelReason] ?? it.cancelReason ?? '취소';
}

function renderTimeline(r) {
  const ol = document.getElementById('timeline');
  clear(ol);
  const items = r.interventions.timeline.slice(-12).reverse();
  if (items.length === 0) { ol.append(h('li', 'muted', '아직 개입이 없어요')); return; }
  for (const it of items) {
    const rule = RULE[it.rule] ?? { label: it.rule, color: C('--ink-2') };
    const li = h('li');
    const dot = h('span', 'dot');
    const filled = it.end === 'executed' || it.end === 'closed_now';
    if (filled) { dot.classList.add('filled'); dot.style.background = rule.color; }
    else dot.style.boxShadow = `0 0 0 2px ${rule.color}`;
    li.append(dot, h('span', 'when', `${mdhm(it.at)}  ${rule.label}${it.rewarn ? ' · 다시 경고' : ''}`), h('span', 'tag', MODE[it.mode]));
    const extra = [endText(it)];
    if (it.snoozedMinutes) extra.push(`${it.snoozedMinutes}분 미룸`);
    if (it.outcomeGrp) extra.push(`10분 뒤 ${GROUP[it.outcomeGrp]?.label ?? (it.outcomeGrp === 'idle' ? '미사용' : it.outcomeGrp)}`);
    li.append(h('span', 'what', extra.join(' · ')));
    ol.append(li);
  }
}

function renderAcceptance(r) {
  const a = r.acceptance;
  const ul = document.getElementById('acceptList');
  clear(ul);
  const row = (k, v, sep) => {
    const li = h('li', sep ? 'sep' : '');
    li.append(h('span', '', k), h('span', '', v));
    ul.append(li);
  };
  const p = (x, y) => (y ? ` (${pct(x, y)}%)` : '');
  row('끝난 R1·R2 개입', `${a.ended}건`);
  row('· 유예 중 스스로 그만둠', `${a.selfStopped}건${p(a.selfStopped, a.ended)}`);
  row("· 배너 '지금 닫기'", `${a.closedNow}건${p(a.closedNow, a.ended)}`);
  row('· 유예가 끝나 강제 실행', `${a.enforced}건${p(a.enforced, a.ended)}`);
  row('실행 10분 뒤 행동이 바뀜', `${a.outcomeChanged}/${a.outcomeChecked}${p(a.outcomeChanged, a.outcomeChecked)}`, true);
  row('직접 요청한 생산 모드', `${a.focusRequests}번`);
  row('미룸 (snooze)', `${a.snoozes.count}번 · ${a.snoozes.minutes}분`, true);
  row('일시 정지', `${a.pauses.count}번 · ${hm(a.pauses.minutes)}`);
  row('쉬는 시간 중 다시 경고', `${a.rewarnings}번`);
}

function renderTools(r) {
  const ul = document.getElementById('toolList');
  clear(ul);
  document.getElementById('toolsNote').textContent = r.tools.since
    ? `${mdhm(r.tools.since)}부터 기록 · gateway는 규칙이 직접 부른 호출`
    : 'guardian 재시작 후부터 기록돼요';
  if (r.tools.byTool.length === 0) { ul.append(h('li', 'muted', '아직 호출 없음')); return; }
  const max = Math.max(...r.tools.byTool.map((t) => t.agent + t.gateway + t.failed));
  for (const t of r.tools.byTool) {
    const total = t.agent + t.gateway + t.failed;
    const li = h('li');
    const name = h('span', 'name', t.tool);
    name.title = t.tool;
    const track = h('span', 'track');
    const fill = h('span', 'fill');
    fill.style.display = 'block';
    fill.style.width = `${(total / max) * 100}%`;
    fill.style.background = C('--card-dark');
    track.append(fill);
    const val = h('span', 'val', `${total}`);
    li.append(name, track, val);
    li.addEventListener('mousemove', (e) => showTip(e, `<b>${t.tool}</b><br>agent ${t.agent} · gateway ${t.gateway} · 실패 ${t.failed}`));
    li.addEventListener('mouseleave', hideTip);
    ul.append(li);
  }
}

// ── page ────────────────────────────────────────────────────────────────

function renderStatus(r) {
  // collector and guardian both beat every 5 s: allow a few missed beats.
  const set = (id, name, at, limitMs, extra) => {
    const pill = document.getElementById(id);
    const alive = !!at && r.generatedAt - at < limitMs;
    pill.classList.toggle('up', alive);
    pill.classList.toggle('down', !alive);
    pill.lastChild.textContent = alive ? `${name}${extra ?? ''}` : `${name} 꺼짐`;
    pill.title = at ? `마지막 신호 ${mdhm(at)}` : '신호 없음';
  };
  set('collectorPill', 'collector', r.status.collectorAt, 15_000);
  set('guardianPill', 'guardian', r.status.guardianAt, 15_000, r.status.guardianDemo ? ' · 데모 모드' : '');
  document.getElementById('updated').textContent = `${mdhm(r.generatedAt)} 기준`;
}

function renderAll() {
  const r = report;
  if (!r) return;
  if (!selectedDay || !r.week.days.some((d) => d.day === selectedDay)) selectedDay = r.today.day;
  renderStatus(r);
  renderToday(r);
  renderGauge(r);
  renderWeek(r);
  renderCategories(r);
  renderCurve(r);
  renderCounts(r);
  renderInterventionTiles(r);
  renderByDay(r);
  renderTimeline(r);
  renderAcceptance(r);
  renderTools(r);
  renderAgent(r);
}

async function load() {
  const btn = document.getElementById('refresh');
  btn.disabled = true;
  const err = document.getElementById('error');
  try {
    report = await window.api.getReport();
    err.hidden = true;
    renderAll();
  } catch (e) {
    err.textContent = `데이터를 불러오지 못했어요: ${e.message}`;
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
}

document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('on', p.id === b.dataset.tab));
}));
document.querySelectorAll('#dataset button').forEach((b) => b.addEventListener('click', () => {
  dataset = b.dataset.set;
  document.querySelectorAll('#dataset button').forEach((x) => x.classList.toggle('on', x === b));
  if (report) { renderCounts(report); renderByDay(report); }
}));
document.getElementById('refresh').addEventListener('click', load);

load();
setInterval(load, 10_000);
