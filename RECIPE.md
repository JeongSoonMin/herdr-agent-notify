# Agent Alerts

A Herdr sidebar mod that watches agent statuses and pushes Slack/Discord webhook alerts when an agent needs your answer (`blocked`) or finishes (`done`). Configured entirely by pasting webhook URLs into a settings dialog; everything persists in Herdr shared state.

![Agent Alerts settings](preview.png)

## What you see

- **Sidebar chip (30px block, `min 24 / max 48`):** a bell icon + "에이전트 알림" label. Sub-line shows either the last alert (`응답 필요 · <app> · 방금`) or "채널 없음 — 눌러서 등록" when no channels are registered. Clicking it opens the settings dialog. In rail mode (< 160px) it collapses to the bell alone.
- **Settings dialog (overlay, ~320×460):** title + 닫기; a one-line description; three toggles — notify on `blocked` (default on), notify on `done` (default on), toast on send failure (default off); a "등록된 채널" list where each row shows a type badge (Slack/Discord), the masked URL (`maskUrl`: keeps host + first path segment, masks the token tail), and Test / enable-disable / delete buttons with inline confirm; finally a "채널 추가" form — URL input (placeholder shows both webhook examples), an auto-detect hint, and an 추가 button. Invalid or duplicate URLs show an inline error instead of being added.
- **Command palette entry:** `mod.json` declares `"place": "none"` plus a palette item ("에이전트 알림 설정", command `mod.open`, args `{name: "agent-notify"}`, search words including slack/discord/알림/웹훅/webhook) so the dialog is reachable even in layouts without the block.

## How it works

### Detection (`logic.js` — pure, no Herdr imports)

- `diffTransitions(prev, agentsList, {now, catchupMs: 15*60*1000, blocked, done})`:
  - Agents are keyed by pane identity (`agentKey`). First sighting of an agent is a silent baseline — never alert on startup state.
  - Alert only on `working → blocked` and `anything → done`. `done → idle` (the user looked at the result) is deliberately silent; repeated identical states never re-alert.
  - Catch-up: if an agent's `since` timestamp is within `catchupMs`, a transition that happened while the watcher was down still fires once.
  - `blocked`/`done` prefs suppress their event kinds entirely. Agents that disappear are dropped from the snapshot so re-appearing ones re-baseline silently.
- `detectType(url)`: https-only; host `hooks.slack.com` with `/services/` path → `"slack"`; hosts `discord.com` / `discordapp.com` with `/api/webhooks/` path → `"discord"`; anything else → null (rejected in the UI).
- Payloads: Slack `{text}` mrkdwn ("🔔 *에이전트 알림* — …" style, bold status + agent/app + elapsed); Discord `{embeds:[{title, description, color}]}` with orange `0xE8A33D` for blocked, green `0x5FB878` for done. `payloadFor(type, event)` routes; `buildTestPayload()` is the Test-button message.
- `postJson(fetchImpl, url, payload)`: POST JSON via the injected fetch (Herdr's shell fetch in-app, global fetch in Node tests), returns `{ok, status, text}` — never throws on HTTP errors so the caller can batch failures.

### Watcher & UI (`main.js`)

- `startWatcher(cx)` spawns one long-lived task: loop { `cx.sleep(5000)` → read prefs/channels → `agents()` → `diffTransitions` against a closure-local `prev` snapshot }. On events: write `agent-notify.last` (chip label), then POST to every enabled channel; collect failures and optionally `notify()` an error toast. The loop breaks when the build is replaced/closed (stale-context errors match `/no longer valid|reloaded|closed/i`).
- Guarded start: the watcher only spawns from a docked copy (`!checking()` path) and never from overlay copies (`props().overlay`), so opening the dialog doesn't double-run sends.
- Settings I/O: `getPrefs()/setPrefs()` over shared key `agent-notify.prefs`; channels array under `agent-notify.channels` (each `{id, type, url, enabled}`); last-alert label under `agent-notify.last`. All via Herdr `shared()/setShared()` — persisted to `shared.json`, readable by other mods.
- The URL input tracks its value through an `Input.on("change")` handler into view state (`this.urlText`) rather than reading the widget at click time; Test runs inside its own `cx.spawn(async acx => …)` so the async fetch never touches a stale sync context.

## Rebuilding from scratch

1. Scaffold `mods/agent-notify/{mod.json, main.js, logic.js}` per Herdr's AGENTS.md (gpui-kit View + `herdr` module imports only; no HTML/CSS/webview/setTimeout).
2. Implement `logic.js` first — it is pure and unit-testable with Node (`package.json` with `"type": "module"`); cover detectType, diffTransitions baseline/catchup/suppression rules, and payload shapes before touching UI.
3. Build the chip + dialog in `main.js`; keep all async work inside `cx.spawn`.
4. Mount a block in a layout (`place: "none` never auto-docks), run `herdr-app check`, then live-test with a fake agent script emitting OSC 7501 (`printf '\033]7501;state=working\007'` … `blocked`) launched via `herdr-app do tab.new --argv '[…]'` — plain `hc run` sub-agents never appear in `agents()`.