import fs from "fs";
import zlib from "zlib";
import Database from "better-sqlite3";

// How many LLM tokens the agent spent, read from OpenClaw's own records.
//
// OpenClaw writes every LLM reply to its agent database (transcript_events)
// with the provider's usage: input, output (thinking included), cache read /
// write and cost. We only READ that file (OpenClaw's internal format, checked
// against 2026.11.10) and copy numbers into our agent_usage table:
//   - alert: one webhook alert runs as one OpenClaw session (agent:main:cron:*).
//     Which rule it was is read from our own fixed alert wording, then the
//     session is matched to our intervention by time.
//   - chat: the Discord session (agent:main:discord:*). Calls are grouped into
//     turns by the user message they answer; tool names are kept per call.
// Message text is never copied. Not counted: OpenClaw's memory embeddings
// (not in the transcript). Failed calls are kept with 0 tokens as recorded.
// Entries OpenClaw writes itself (provider "openclaw": an alert's final
// sentence copied into the chat, slash commands) are not LLM calls: skipped.
// Early records have tokens but cost 0 (OpenClaw did not price them yet):
// their cost is estimated from the same model's per-token prices in other
// records and flagged (costEstimated).

export type UsageCall = {
  at: number;
  kind: "alert" | "chat";
  session: string;
  rule: string | null;
  turnAt: number | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  costEstimated: boolean;
  ok: boolean;
  errorKind: string | null;
  tools: string[];
  model: string | null;
};

type Cost = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
type Msg = {
  role?: string;
  provider?: string;
  content?: unknown;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: Cost };
  stopReason?: string;
  errorMessage?: string;
  model?: string;
  timestamp?: number;
};

/** Which of our alerts this is, from the fixed wording in messenger.ts. */
export function alertRule(text: string): string | null {
  if (text.includes("일시 정지 시간이 끝나")) return "resume";
  if (text.includes("오락·여가 콘텐츠를")) return "R3";
  if (text.includes("공부·작업 시간이")) return "R2";
  if (text.includes("오락 콘텐츠를") && text.includes("연속")) return "R1";
  return null;
}

export function errorKind(message: string | undefined): string {
  const m = message ?? "";
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(m)) return "network";
  if (/high demand|overloaded|503|UNAVAILABLE/i.test(m)) return "overloaded";
  if (/429|quota|rate|RESOURCE_EXHAUSTED|API error/i.test(m)) return "api_error";
  return "other";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: { type?: string; text?: string }) => (c?.type === "text" ? c.text ?? "" : "")).join("\n");
}

function toolNames(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((c: { type?: string; name?: string }) => c?.type === "toolCall" && typeof c.name === "string")
    .map((c: { name: string }) => c.name.replace(/^guardian__/, ""));
}

/** Reads every LLM call of our alert and chat sessions from OpenClaw's database. */
export function readOpenClawUsage(file: string): UsageCall[] {
  if (!fs.existsSync(file)) throw new Error(`OpenClaw agent database not found: ${file}`);
  const odb = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = odb.prepare(`
      SELECT w.session_key AS key, t.session_id AS sid, t.seq, t.created_at, t.event_json, t.event_zstd
      FROM transcript_events t JOIN session_windows w ON w.session_id = t.session_id
      WHERE w.session_key LIKE 'agent:main:cron:%' OR w.session_key LIKE 'agent:main:discord:%'
      ORDER BY t.session_id, t.seq
    `).iterate() as Iterable<{ key: string; sid: string; seq: number; created_at: number; event_json: string | null; event_zstd: Buffer | null }>;

    const calls: UsageCall[] = [];
    // Per-token prices seen per model, for records that were not priced.
    const prices = new Map<string, { input: number[]; output: number[]; cacheRead: number[]; cacheWrite: number[] }>();
    const unpriced: Array<{ call: UsageCall; model: string }> = [];
    const ruleOf = new Map<string, string | null>(); // alert session → rule
    let lastUserAt = new Map<string, number>(); // chat session → time of the user message being answered
    for (const r of rows) {
      let raw = r.event_json;
      if (raw === null && r.event_zstd) raw = zlib.zstdDecompressSync(r.event_zstd).toString("utf8");
      if (!raw) continue;
      let msg: Msg | undefined;
      try {
        msg = (JSON.parse(raw) as { message?: Msg }).message;
      } catch {
        continue;
      }
      if (!msg) continue;
      const kind = r.key.includes(":cron:") ? "alert" : "chat";
      const at = typeof msg.timestamp === "number" ? msg.timestamp : r.created_at;

      if (msg.role === "user") {
        if (kind === "alert") {
          if (!ruleOf.get(r.sid)) ruleOf.set(r.sid, alertRule(textOf(msg.content)));
        } else {
          lastUserAt.set(r.sid, at);
        }
        continue;
      }
      if (msg.role !== "assistant" || !msg.usage || msg.provider === "openclaw") continue;
      const u = msg.usage;
      const ok = msg.stopReason !== "error";
      const model = msg.model ?? "";
      const p = prices.get(model) ?? { input: [], output: [], cacheRead: [], cacheWrite: [] };
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const tokens = u[k] ?? 0;
        const cost = u.cost?.[k] ?? 0;
        if (tokens > 0 && cost > 0) p[k].push(cost / tokens);
      }
      prices.set(model, p);
      const call: UsageCall = {
        at,
        kind,
        session: r.sid,
        rule: null, // filled below for alerts
        turnAt: kind === "chat" ? lastUserAt.get(r.sid) ?? null : null,
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        total: u.totalTokens ?? 0,
        cost: u.cost?.total ?? 0,
        costEstimated: false,
        ok,
        errorKind: ok ? null : errorKind(msg.errorMessage),
        tools: toolNames(msg.content),
        model: msg.model ?? null,
      };
      calls.push(call);
      if (call.cost === 0 && call.input + call.output + call.cacheRead + call.cacheWrite > 0) unpriced.push({ call, model });
    }
    const mid = (v: number[]) => {
      if (v.length === 0) return null;
      const s2 = [...v].sort((a, b) => a - b);
      return s2[Math.floor(s2.length / 2)]!;
    };
    for (const { call, model } of unpriced) {
      const p = prices.get(model);
      const pIn = p ? mid(p.input) : null;
      const pOut = p ? mid(p.output) : null;
      if (!p || pIn === null || pOut === null) continue; // no price known for this model: left at 0
      call.cost = call.input * pIn + call.output * pOut + call.cacheRead * (mid(p.cacheRead) ?? 0) + call.cacheWrite * (mid(p.cacheWrite) ?? 0);
      call.costEstimated = true;
    }
    for (const c of calls) if (c.kind === "alert") c.rule = ruleOf.get(c.session) ?? null;
    lastUserAt = new Map();
    return calls;
  } finally {
    odb.close();
  }
}

/**
 * Links each alert session to the intervention that sent it: same rule, sent
 * (plan.message = 'sent'), decided at most 5 s after or 5 minutes before the
 * session's first call (R3 can wait out the per-minute cap). Nearest first,
 * each intervention used once.
 */
export function matchAlerts(db: Database.Database, calls: UsageCall[]): Map<string, number> {
  const firstAt = new Map<string, { at: number; rule: string }>();
  for (const c of calls) {
    if (c.kind !== "alert" || !c.rule || c.rule === "resume") continue;
    const f = firstAt.get(c.session);
    if (!f || c.at < f.at) firstAt.set(c.session, { at: c.at, rule: c.rule });
  }
  const ivs = db.prepare(`
    SELECT id, rule, decided_at FROM interventions
    WHERE rule IN ('R1', 'R2', 'R3') AND json_extract(plan, '$.message') = 'sent'
  `).all() as Array<{ id: number; rule: string; decided_at: number }>;
  const used = new Set<number>();
  const out = new Map<string, number>();
  const sessions = [...firstAt.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [sid, f] of sessions) {
    let best: { id: number; gap: number } | null = null;
    for (const iv of ivs) {
      if (iv.rule !== f.rule || used.has(iv.id)) continue;
      const gap = f.at - iv.decided_at;
      if (gap < -5_000 || gap > 5 * 60_000) continue;
      if (!best || Math.abs(gap) < Math.abs(best.gap)) best = { id: iv.id, gap };
    }
    if (best) {
      used.add(best.id);
      out.set(sid, best.id);
    }
  }
  return out;
}

/** Replaces agent_usage with these calls. Returns how many were stored. */
export function storeUsage(db: Database.Database, calls: UsageCall[], links: Map<string, number>): number {
  const insert = db.prepare(`
    INSERT INTO agent_usage (at, kind, session, rule, intervention_id, turn_at, input, output, cache_read, cache_write, total, cost, cost_estimated, ok, error_kind, tools, model)
    VALUES (@at, @kind, @session, @rule, @iv, @turnAt, @input, @output, @cacheRead, @cacheWrite, @total, @cost, @est, @ok, @errorKind, @tools, @model)
  `);
  db.transaction(() => {
    db.prepare("DELETE FROM agent_usage").run();
    for (const c of calls) {
      insert.run({
        ...c,
        iv: links.get(c.session) ?? null,
        est: c.costEstimated ? 1 : 0,
        ok: c.ok ? 1 : 0,
        tools: c.tools.length ? c.tools.join(",") : null,
      });
    }
  })();
  return calls.length;
}
