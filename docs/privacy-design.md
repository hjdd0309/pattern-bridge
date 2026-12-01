# Privacy Design

[한국어](privacy-design.ko.md)

Pattern Bridge (바른생활지킴이) watches what is on the screen in order to decide
when an AI agent should step in. Its privacy property is architectural: raw
activity data is collected, judged and stored on the user's own PC, and only a
short, fixed-form summary ever reaches the agent. This document states exactly
what is collected, what is never collected, what leaves the PC, and how long
each record is kept.

## 1. Architecture: what stays local, what leaves

```mermaid
flowchart LR
    subgraph LOCAL["🔒 User's PC (local)"]
        direction TB
        EXT["Browser extension<br/>tab reports · banner · tab close/open"]
        COL["collector<br/>active window · input counts · files · heartbeat"]
        DB[("SQLite<br/>data/pattern-bridge.sqlite")]
        GUA["guardian<br/>1-minute judgment · rules R1–R3 · interventions"]
        MCP["바른생활지킴이 MCP server<br/>127.0.0.1:7703"]
        UI["Dashboard (npm run ui)<br/>read-only"]
        EXT -->|"HTTP 127.0.0.1:7701"| COL
        COL --> DB
        DB --> GUA
        GUA --> DB
        GUA <-->|"WebSocket 127.0.0.1:7702<br/>fixed commands"| EXT
        GUA --- MCP
        DB --> UI
    end

    GUA -->|"① alert: summary text only"| OC["OpenClaw (agent)<br/>LLM: Gemini"]
    GUA -->|"② rule action: tool name + intervention ID"| OC
    OC -->|"tool calls"| MCP
    OC <--> DC["Discord<br/>(one allowed user)"]

    style LOCAL fill:#eef6ee,stroke:#2e7d32,stroke-width:1.5px
    style OC fill:#fdecea,stroke:#c62828
    style DC fill:#fdecea,stroke:#c62828
```

- The collector, guardian, extension link, MCP server and dashboard all run on
  the PC and listen on `127.0.0.1` only.
- Two kinds of request leave the guardian, both to OpenClaw (§3): an alert
  message for Discord, and a tool call that runs a rule's action. Neither
  carries a URL, a title, a file path or an app name.
- OpenClaw forwards text to its LLM (Gemini) and to Discord. Whatever reaches
  OpenClaw should be treated as leaving the PC.

## 2. What is collected, and what is never collected

### 2-1. Events

| Event | Source | Stored | Not stored |
|---|---|---|---|
| `window_focus` | active window, checked every second | app name, process id, platform, category | **window title** (read to classify the window, then dropped) |
| `browser_tab` | our extension, on tab changes | URL, page title, tab/window id, active, audible, browser, category | page content, form data, cookies, history |
| `input_activity` | global input hook, flushed every minute | **counts** of keys, clicks, wheel turns, whether the mouse moved | which keys, typed text, cursor positions |
| `file_open` / `file_save` | file watcher on Desktop / Documents / Downloads | path, extension | file content |
| collector heartbeat | every 5 s, removed on a clean stop | process id, start and update time | — |

Rules applied **before** anything is stored:

- **Window titles are never stored.** Outside browsers a title is often
  personal text (an untitled Notepad note shows its first line, KakaoTalk
  shows the chat partner's name). In a browser it is the page title, which the
  extension already reports together with the URL, so URL-based rules apply in
  one place. (`src/collector/window-monitor.ts`)
- **Local files opened in a browser** keep only the extension:
  `file:///C:/folder/강의.pdf` → `file:///local.pdf`, title cleared.
- **Sensitive sites** keep only the domain: `https://obank.kbstar.com/quics?...`
  → `https://obank.kbstar.com/`, title cleared. See §2-2.

Classification always sees the original URL and title first, so the category
stays correct; only the stored copy is reduced.

### 2-2. Sensitive sites

A site is sensitive when its domain is, or is under, one listed in
`config/intervention.json` → `privacy.sensitiveDomains`, or its category is in
`privacy.sensitiveCategories`.

| Group | Default entries |
|---|---|
| Category | `finance` (brokerages, card companies, crypto exchanges, … as classified by `config/categories.json`) |
| Banks | kbstar.com, shinhan.com, wooribank.com, kebhana.com, hanabank.com, ibk.co.kr, nonghyup.com, kakaobank.com, tossbank.com, toss.im, kbanknow.com, citibank.co.kr, standardchartered.co.kr, epostbank.go.kr |
| Health | nhis.or.kr, hira.or.kr, snuh.org, amc.seoul.kr, severance.healthcare, samsunghospital.com, cmcseoul.or.kr, khmc.or.kr, khnmc.or.kr |
| Government | go.kr, gov.kr (every site under them, e.g. hometax, wetax, 정부24) |

Matching is by domain suffix: `go.kr` covers `www.hometax.go.kr`, while
`notkbstar.com` does not match `kbstar.com`. The collector reads the lists at
start-up (`src/collector/sensitive.ts`); its log line prints the stored URL, so
it shows the domain only for these sites too.

### 2-3. Never collected

- Keystroke content: only counts are kept; key codes are never stored.
- File content: files are never opened or read.
- Page content: the extension reads only the tab's URL, title and audible
  flag. Its banner is injected to show a countdown; it does not read the page.
- Screenshots, screen video, microphone audio, clipboard.
- Cookies, passwords, session tokens.

Events recorded before these rules can be brought in line with
`npm run redact-titles` (removes stored window titles, reduces local-file and
sensitive-site URLs). Stop the collector and guardian first; the database is
vacuumed afterwards so the old text does not linger in free pages.

## 3. What leaves the PC

### 3-1. Alerts (webhook to OpenClaw)

One message per intervention (R1, R2 and R3; re-warnings are banner-only),
built by `buildMessage()` in `src/guardian/messenger.ts`. It contains the rule,
minutes, the time of day and the planned action. Example (R1):

```json
{
  "message": "[바른생활지킴이]\n상황: 오락 콘텐츠를 40분째 연속으로 보고 있습니다.\n예정 동작: 300초 뒤 오락 탭을 정리합니다. 화면에도 카운트다운이 표시됩니다.\n사용자에게 정리 예정임을 알리고 잠깐 쉬어 가자고 권해 주세요.\n사이트 이름이나 페이지 제목은 언급하지 말고, 한국어로 한두 문장만 짧고 부드럽게 말해 주세요.",
  "name": "PatternBridge",
  "deliver": true,
  "channel": "discord",
  "to": "<Discord channel ID>"
}
```

- ✅ "40 minutes of entertainment in a row", "productive time 20 min vs 60 min
  usual by 15:00", "2 h of entertainment and leisure today"
- ❌ never: site names, URLs, page or window titles, file paths, app names
- Caps: at most 40 messages a day; R3 and the pause-ended notice also wait out
  a one-per-minute cap.

### 3-2. Rule actions (Gateway tool call)

When a grace period ends (or "close now" is pressed on the banner), the
guardian calls OpenClaw's Gateway `POST /tools/invoke` with only a tool name
and an intervention ID, e.g. `{"tool": "guardian__close_entertainment_tabs",
"args": {"interventionId": 42}}`. No LLM is involved in this path. OpenClaw
then calls our MCP server, which runs the action locally. What to close or open
was decided by the guardian beforehand and never leaves the PC. If OpenClaw
does not answer within 5 s, the guardian runs the action itself (fallback).

### 3-3. Chat (Discord ↔ agent ↔ MCP tools)

The user can talk to the agent on Discord ("pause for 30 minutes", "why did
that happen?"). The user's own messages go to the LLM. The agent can call ten
MCP tools (`src/guardian/mcp-server.ts`):

- Arguments are numbers and fixed words only: an intervention ID, 1–10 minutes
  to snooze, a pause preset or 1–600 minutes.
- Answers carry rules, states, minutes, times and category names only. R2's
  workspace (the sites and files focus mode would open) is never returned.
- The server listens on `127.0.0.1`, requires a Bearer token, and rejects
  browser requests (`Origin` header) and foreign `Host` names.
- OpenClaw is limited to these tools (`tools.profile: "minimal"` plus
  `bundle-mcp`; no shell, file or web tools), and Discord accepts one allowed
  user only (`docs/openclaw-setup.md`). Since the agent cannot read web pages
  or files, no outside text can reach the LLM to inject instructions.

### 3-4. Tokens

`OPENCLAW_TOKEN` (webhook), `OPENCLAW_GATEWAY_TOKEN` (Gateway, owner-level),
`GUARDIAN_MCP_TOKEN` (MCP server) and `EXTENSION_TOKEN` (extension ↔
collector/guardian) live in `.env` only. Request headers are never logged.

## 4. Local storage and retention

All tables live in `data/pattern-bridge.sqlite`, which never leaves the PC.

| Table | Contents | Kept |
|---|---|---|
| `user_events` | events of §2 | full URL, page title and file path for **30 days**, then reduced to domain, category and extension (`privacy.rawRetentionDays`) |
| `activity_minutes` | one row per judged minute: group, category, app, domain | **90 days** (`privacy.minuteRetentionDays`) |
| `interventions` | rule, times, status, who ran it, cancel reason, outcome 10 min later, mode (demo/real). For R2 the plan also holds its workspace: front pages of the usual work sites (e.g. `https://github.com`) and the full paths of up to two recent documents | no limit |
| `tool_calls` | MCP tool name, time, success, caller (gateway/agent), intervention ID — **no arguments** | no limit |
| `sim_interventions` | replay of the rules over past days (`npm run guardian:replay`) | rebuilt on every replay |
| `agent_usage` | the agent's LLM calls copied from OpenClaw's records by `npm run token-report`: time, alert or chat, rule, intervention ID, token counts, cost, success, tool names — **no message text** | rebuilt on every run |
| `daily_summary` | minutes per group per day, pause count and minutes | no limit |
| `guardian_state` | pause, baseline, alive mark, latest minute snapshot | overwritten |
| `collector_status` | heartbeat | overwritten |

`npm run token-report` opens OpenClaw's agent database read-only and copies
numbers only.

The dashboard (`npm run ui`) and `npm run guardian:report` only read these
tables and show numbers, times and category names, never URLs or titles.

There is no button to stop collection or delete data; the user owns the
SQLite file and can delete it.

## 5. Previous direction: pattern engine

The project started as "missed routine alerts": a pattern engine (Bayesian,
PrefixSpan and FFT ensemble) found routines and the agent was told when one was
missed. That code (`src/analyzer`, `src/scheduler`, `detected_patterns`,
`notification_log`) is kept as a basis for comparison but is switched off. Its
webhook used the same summary-only principle; it is not part of the running
system.
