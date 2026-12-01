# 프라이버시 설계

[English](privacy-design.md)

Pattern Bridge(바른생활지킴이)는 AI 에이전트가 언제 나설지 정하려고 화면에서 무엇을 하는지 봅니다. 프라이버시는 정책이 아니라 구조로 지킵니다. 원시 활동 데이터는 사용자 PC 안에서 수집·판단·저장되고, 에이전트에는 정해진 형식의 짧은 요약만 갑니다. 이 문서는 무엇을 수집하고, 무엇을 절대 수집하지 않으며, 무엇이 PC 밖으로 나가고, 각 기록을 얼마나 보관하는지 정확히 적습니다.

## 1. 구조: 로컬에 남는 것과 나가는 것

```mermaid
flowchart LR
    subgraph LOCAL["🔒 사용자 PC (로컬)"]
        direction TB
        EXT["브라우저 확장<br/>탭 보고 · 배너 · 탭 닫기/열기"]
        COL["collector<br/>활성 창 · 입력 횟수 · 파일 · heartbeat"]
        DB[("SQLite<br/>data/pattern-bridge.sqlite")]
        GUA["guardian<br/>1분 판정 · 규칙 R1~R3 · 개입"]
        MCP["바른생활지킴이 MCP 서버<br/>127.0.0.1:7703"]
        UI["대시보드 (npm run ui)<br/>읽기만 함"]
        EXT -->|"HTTP 127.0.0.1:7701"| COL
        COL --> DB
        DB --> GUA
        GUA --> DB
        GUA <-->|"WebSocket 127.0.0.1:7702<br/>정해진 명령만"| EXT
        GUA --- MCP
        DB --> UI
    end

    GUA -->|"① 알림: 요약 문장만"| OC["OpenClaw (에이전트)<br/>LLM: Gemini"]
    GUA -->|"② 규칙 실행: 도구 이름 + 개입 ID"| OC
    OC -->|"도구 호출"| MCP
    OC <--> DC["디스코드<br/>(허용된 사용자 1명)"]

    style LOCAL fill:#eef6ee,stroke:#2e7d32,stroke-width:1.5px
    style OC fill:#fdecea,stroke:#c62828
    style DC fill:#fdecea,stroke:#c62828
```

- collector, guardian, 확장 연결, MCP 서버, 대시보드는 모두 PC 안에서 돌고 `127.0.0.1`에서만 받습니다.
- guardian에서 나가는 요청은 두 가지이고 둘 다 OpenClaw로 갑니다(3장). 디스코드로 보낼 알림 메시지와, 규칙의 동작을 실행하는 도구 호출입니다. 둘 다 URL, 제목, 파일 경로, 앱 이름을 담지 않습니다.
- OpenClaw는 받은 문장을 LLM(Gemini)과 디스코드로 넘깁니다. OpenClaw에 들어간 것은 PC 밖으로 나간 것으로 봅니다.

## 2. 수집하는 것과 하지 않는 것

### 2-1. 이벤트

| 이벤트 | 출처 | 저장 | 저장하지 않음 |
|---|---|---|---|
| `window_focus` | 활성 창, 1초마다 확인 | 앱 이름, 프로세스 ID, 플랫폼, 카테고리 | **창 제목** (분류에만 쓰고 버림) |
| `browser_tab` | 우리 확장, 탭이 바뀔 때 | URL, 페이지 제목, 탭·창 ID, 활성 여부, 소리 재생 여부, 브라우저, 카테고리 | 페이지 내용, 입력한 값, 쿠키, 방문 기록 |
| `input_activity` | 글로벌 입력 훅, 1분마다 | 키·클릭·휠 **횟수**, 마우스 움직임 여부 | 어떤 키인지, 입력한 글자, 커서 위치 |
| `file_open` / `file_save` | 바탕화면·문서·다운로드 폴더 감시 | 경로, 확장자 | 파일 내용 |
| collector heartbeat | 5초마다, 정상 종료하면 지움 | 프로세스 ID, 시작·갱신 시각 | — |

저장하기 **전에** 적용하는 규칙:

- **창 제목은 저장하지 않습니다.** 브라우저 밖 창 제목은 개인 텍스트인 경우가 많습니다(제목 없는 메모장은 첫 줄이, 카카오톡은 대화 상대 이름이 제목이 됨). 브라우저 창 제목은 페이지 제목인데, 확장이 URL과 함께 이미 보내므로 URL 기준 규칙을 한곳에서 적용합니다. (`src/collector/window-monitor.ts`)
- **브라우저로 연 로컬 파일**은 확장자만 남깁니다: `file:///C:/폴더/강의.pdf` → `file:///local.pdf`, 제목 삭제.
- **민감 사이트**는 도메인만 남깁니다: `https://obank.kbstar.com/quics?...` → `https://obank.kbstar.com/`, 제목 삭제. 2-2 참고.

분류는 항상 원본 URL과 제목으로 먼저 하므로 카테고리는 정확하고, 저장되는 사본만 줄어듭니다.

### 2-2. 민감 사이트

도메인이 `config/intervention.json` → `privacy.sensitiveDomains`에 있는 도메인이거나 그 하위 도메인이면, 또는 카테고리가 `privacy.sensitiveCategories`에 있으면 민감 사이트입니다.

| 묶음 | 기본값 |
|---|---|
| 카테고리 | `finance` (`config/categories.json`이 금융으로 분류한 증권사·카드사·가상화폐 거래소 등) |
| 은행 | kbstar.com, shinhan.com, wooribank.com, kebhana.com, hanabank.com, ibk.co.kr, nonghyup.com, kakaobank.com, tossbank.com, toss.im, kbanknow.com, citibank.co.kr, standardchartered.co.kr, epostbank.go.kr |
| 건강 | nhis.or.kr, hira.or.kr, snuh.org, amc.seoul.kr, severance.healthcare, samsunghospital.com, cmcseoul.or.kr, khmc.or.kr, khnmc.or.kr |
| 정부·민원 | go.kr, gov.kr (그 아래 모든 사이트, 예: 홈택스, 위택스, 정부24) |

도메인 끝부분으로 비교합니다. `go.kr`은 `www.hometax.go.kr`을 포함하지만, `notkbstar.com`은 `kbstar.com`에 걸리지 않습니다. collector가 시작할 때 목록을 읽습니다(`src/collector/sensitive.ts`). 로그에는 저장된 URL이 찍히므로 민감 사이트는 로그에도 도메인만 남습니다.

### 2-3. 절대 수집하지 않는 것

- 입력 내용: 횟수만 남기고 키 코드는 저장하지 않습니다.
- 파일 내용: 파일을 열거나 읽지 않습니다.
- 페이지 내용: 확장은 탭의 URL, 제목, 소리 재생 여부만 읽습니다. 배너는 카운트다운을 보여 주려고 넣는 것이고 페이지를 읽지 않습니다.
- 스크린샷, 화면 녹화, 마이크 소리, 클립보드.
- 쿠키, 비밀번호, 세션 토큰.

이 규칙 전에 쌓인 기록은 `npm run redact-titles`로 맞출 수 있습니다(저장된 창 제목 삭제, 로컬 파일·민감 사이트 URL 줄이기). collector와 guardian을 먼저 끄고 실행하세요. 끝나면 DB를 압축(VACUUM)해서 지운 글자가 빈 공간에 남지 않게 합니다.

## 3. PC 밖으로 나가는 것

### 3-1. 알림 (OpenClaw 웹훅)

개입마다 메시지 하나(R1, R2, R3. 쉬는 중 다시 경고는 배너만)를 `src/guardian/messenger.ts`의 `buildMessage()`가 만듭니다. 규칙, 시간(분), 시간대, 예정 동작만 들어갑니다. 예시(R1):

```json
{
  "message": "[바른생활지킴이]\n상황: 오락 콘텐츠를 40분째 연속으로 보고 있습니다.\n예정 동작: 300초 뒤 오락 탭을 정리합니다. 화면에도 카운트다운이 표시됩니다.\n사용자에게 정리 예정임을 알리고 잠깐 쉬어 가자고 권해 주세요.\n사이트 이름이나 페이지 제목은 언급하지 말고, 한국어로 한두 문장만 짧고 부드럽게 말해 주세요.",
  "name": "PatternBridge",
  "deliver": true,
  "channel": "discord",
  "to": "<디스코드 채널 ID>"
}
```

- ✅ "오락 40분 연속", "평소 15시까지 60분인데 오늘 생산 20분", "오늘 오락·여가 2시간"
- ❌ 절대 없음: 사이트 이름, URL, 페이지·창 제목, 파일 경로, 앱 이름
- 한도: 하루 최대 40건. R3 제안과 정지 끝 알림은 분당 1건 한도도 지킵니다.

### 3-2. 규칙 실행 (Gateway 도구 호출)

유예가 끝나거나 배너에서 "지금 닫기"를 누르면, guardian은 OpenClaw Gateway `POST /tools/invoke`에 도구 이름과 개입 ID만 보냅니다. 예: `{"tool": "guardian__close_entertainment_tabs", "args": {"interventionId": 42}}`. 이 경로에는 LLM이 끼지 않습니다. OpenClaw가 우리 MCP 서버를 부르고, 동작은 PC 안에서 실행됩니다. 무엇을 닫고 열지는 guardian이 미리 정해 두고 PC 밖으로 내보내지 않습니다. OpenClaw가 5초 안에 답하지 않으면 guardian이 직접 실행합니다(fallback).

### 3-3. 대화 (디스코드 ↔ 에이전트 ↔ MCP 도구)

사용자는 디스코드로 에이전트와 대화할 수 있습니다("30분만 멈춰 줘", "왜 걸렸어?"). 사용자가 쓴 메시지는 LLM으로 갑니다. 에이전트는 MCP 도구 10개(`src/guardian/mcp-server.ts`)를 부를 수 있습니다.

- 인자는 숫자와 정해진 값만 받습니다: 개입 ID, 미룰 분(1~10), 정지 프리셋 또는 분(1~600).
- 응답에는 규칙, 상태, 분, 시각, 카테고리 이름만 들어갑니다. R2가 열 작업 사이트와 파일 목록은 절대 응답에 넣지 않습니다.
- 서버는 `127.0.0.1`에서만 받고, Bearer 토큰이 필요하며, 브라우저 요청(`Origin` 헤더)과 다른 `Host` 이름은 거절합니다.
- OpenClaw는 이 도구만 쓰도록 제한합니다(`tools.profile: "minimal"` + `bundle-mcp`, 셸·파일·웹 도구 없음). 디스코드는 허용된 사용자 1명만 받습니다(`docs/openclaw-setup.md`). 에이전트가 웹 페이지나 파일을 읽을 수 없으므로, 외부 텍스트가 LLM에 들어가 지시를 바꿀 길이 없습니다.

### 3-4. 토큰

`OPENCLAW_TOKEN`(웹훅), `OPENCLAW_GATEWAY_TOKEN`(Gateway, 소유자 권한), `GUARDIAN_MCP_TOKEN`(MCP 서버), `EXTENSION_TOKEN`(확장 ↔ collector·guardian)은 `.env`에만 둡니다. 요청 헤더는 로그에 남기지 않습니다.

## 4. 로컬 저장과 보관 기간

모든 표는 `data/pattern-bridge.sqlite`에 있고, 이 파일은 PC 밖으로 나가지 않습니다.

| 표 | 내용 | 보관 |
|---|---|---|
| `user_events` | 2장의 이벤트 | 전체 URL, 페이지 제목, 파일 경로는 **30일**, 이후 도메인·카테고리·확장자만 남김 (`privacy.rawRetentionDays`) |
| `activity_minutes` | 판정한 1분마다 한 줄: 그룹, 카테고리, 앱, 도메인 | **90일** (`privacy.minuteRetentionDays`) |
| `interventions` | 규칙, 시각, 상태, 실행 주체, 취소 사유, 10분 뒤 결과, 모드(demo/real). R2는 계획에 작업 공간도 담음: 평소 작업 사이트의 첫 화면 주소(예: `https://github.com`)와 최근 문서 최대 2개의 전체 경로 | 기한 없음 |
| `tool_calls` | MCP 도구 이름, 시각, 성공 여부, 호출 주체(gateway/agent), 개입 ID. **인자는 없음** | 기한 없음 |
| `sim_interventions` | 지난 기록에 규칙을 다시 적용한 결과 (`npm run guardian:replay`) | 리플레이할 때마다 새로 계산 |
| `agent_usage` | `npm run token-report`가 OpenClaw 기록에서 옮긴 에이전트의 LLM 호출: 시각, 알림·대화 구분, 규칙, 개입 ID, 토큰 수, 비용, 성공 여부, 도구 이름. **문장 내용은 없음** | 실행할 때마다 새로 계산 |
| `daily_summary` | 하루 그룹별 분, 정지 횟수와 시간 | 기한 없음 |
| `guardian_state` | 일시 정지, 기준선, 살아 있다는 표시, 최근 1분 판정 | 덮어씀 |
| `collector_status` | heartbeat | 덮어씀 |

`npm run token-report`는 OpenClaw 에이전트 DB를 읽기 전용으로 열고 숫자만 옮깁니다.

대시보드(`npm run ui`)와 `npm run guardian:report`는 이 표를 읽기만 하고, 숫자·시각·카테고리 이름만 보여 줍니다. URL과 제목은 보여 주지 않습니다.

수집을 끄는 버튼이나 데이터를 지우는 기능은 따로 없습니다. SQLite 파일은 사용자 소유이고 직접 지울 수 있습니다.

## 5. 이전 방향: 패턴 엔진

이 프로젝트는 "루틴 놓침 알림"으로 시작했습니다. 패턴 엔진(베이지안, PrefixSpan, FFT 앙상블)이 루틴을 찾고, 루틴을 놓치면 에이전트에 알렸습니다. 그 코드(`src/analyzer`, `src/scheduler`, `detected_patterns`, `notification_log`)는 비교 근거로 남겨 두었지만 기능은 꺼져 있습니다. 그 웹훅도 요약만 보내는 같은 원칙을 따랐고, 지금 돌아가는 시스템에는 포함되지 않습니다.
