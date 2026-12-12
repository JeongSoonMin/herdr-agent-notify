# Agent Alerts

A Herdr sidebar mod (`mods/agent-notify/`) that watches agent statuses and pushes Slack/Discord webhook alerts when an agent needs your answer (`blocked`) or finishes a task (`done`). Configured entirely by pasting webhook URLs into a settings dialog; channels and preferences persist in Herdr shared state, with a mirror + disk backup layer so they survive shared-store key loss.

![Agent Alerts settings](preview.png)

## What you see

- **Sidebar chip (~30px block, `min 24 / max 48`):** a status dot (accent when at least one channel is enabled, dim otherwise) + an **"Agent alerts"** title with a sub-line: `N channel(s) · watching`, or `No channels — click to add`. When `agent-notify.last` exists, a dim right-aligned label shows it (`Needs response · <app> · 2m ago`). Hover tooltip; clicking anywhere opens the settings dialog.
- **Settings dialog (overlay 480×560):** header "Agent alerts" + **Close** button (Esc closes too); a one-line description; **Notifications** — three toggle rows with On/Off pills: *Alert on blocked (needs response)* (default on), *Alert on done (task complete)* (default on), *Also show an app toast on send failure* (default off). **Channels (N)** scrollable list — each row has a type badge (Slack = accent, Discord = raised), the masked URL (`maskUrl`: host + last 6 chars of the token tail, e.g. `hooks.slack.com…0afCFQ`; clicking swaps between masked and full URL), and buttons **On/Off** (enable/disable), **Test** (sends a test payload; inline result — green `OK (HTTP n)` or red `Failed …` with a response snippet), **Copy** (real URL to clipboard, label flips to "Copied" for ~1.6 s) and **Delete** (removes immediately). Empty state prompts pasting a URL below. Finally the **Add channel** form: URL input whose placeholder shows both webhook examples, a helper line that live-detects the type while typing (`Detected: Slack webhook`) and surfaces inline errors (invalid / duplicate URL) in the danger color with a red input border; **Add** button or Enter submits.
- **Command palette entry:** `mod.json` declares `"place": "none"` plus a palette item ("Agent alerts settings", command `mod.open`, args `{name: "agent-notify"}`, search words covering slack/discord/알림/웹훅/webhook/channel/notifications/blocked/done), so the dialog is reachable even in layouts without the block.

## How it behaves

### Detection (`logic.js` — pure, no Herdr imports)

- `diffTransitions(prev, agentsList, {now, catchupMs: 15*60*1000, blocked, done})`:
  - Agents are keyed by identity (`agentKey`: pane → address → space/tab). First sighting is a silent baseline — never alert on startup state — **except** when the agent's `since` timestamp is within `catchupMs`, so a transition that happened while the watcher was down still fires once after an app restart.
  - Alert only on transitions *into* `blocked`/`done`. Repeated identical states never re-alert; agents that disappear are dropped from the snapshot so re-appearing ones re-baseline silently. The `blocked`/`done` prefs suppress their event kinds entirely.
- `detectType(url)`: https-only. Host `hooks.slack.com` → `"slack"` (any path); hosts `discord.com` / `discordapp.com` / `ptb.discord.com` with an `/api/webhooks/` path prefix → `"discord"`; anything else → null (rejected inline in the UI).
- Payloads: Slack `{text}` mrkdwn — `🔔 *Herdr agent — Needs response* (<app>)` (✅ for done) plus lines `Space: … · Tab: …`, optional `Terminal: <title>` and `Changed: <elapsed>`. Discord gets a color-coded embed: amber `0xfeb039` blocked, green `0x57f287` done. `payloadFor(type, ev)` routes; `buildTestPayload()` is the Test-button message ("Channel connection confirmed.").
- `postJson(fetchImpl, url, payload)`: POST JSON via the injected fetch (Herdr's shell fetch in-app, global fetch in Node tests), returns `{ok, status, text}` — never throws on HTTP errors so the caller can batch failures.

### Watcher & storage (`main.js`)

- `startWatcher(cx)` spawns one long-lived task: loop { sleep 5 s → read prefs/channels → `agents()` → `diffTransitions` against a closure-local snapshot }. On events: write `agent-notify.last` (the chip label), then POST to every enabled channel; collect failures and optionally show an app-level error toast (`prefs.toast`, default off). The loop breaks when the build is replaced/closed (stale-context messages match `/no longer valid|reloaded|closed/i`).
- Guarded start: the watcher only spawns from a docked copy under `!checking()` and never from overlay copies (`props().overlay`), so opening the dialog doesn't double-run sends or strand tasks. `close()` releases the input state.
- Settings I/O and resilience: shared keys `agent-notify.channels` (array of `{id, type, url, enabled}`), `agent-notify.prefs` (only the three known booleans — `sanitizePrefs` drops anything else, because the store was observed mixing values across this mod's keys) and `agent-notify.last`. Herdr's shared store has been seen dropping these keys under concurrent writes (reproduced live 2026-12-11/12), so two backup layers guard them:
  - **L1 — module-scope mirror:** every successful read updates the mirrors; if the store later reads back empty, copies serve from the mirror without re-writing the store (heal-on-read would just churn against a broken key).
  - **L2 — disk backup:** `<appHome>/data/agent-notify/channels.json` + `prefs.json`, written with a CAS expected-value on every mutation; at init (non-checking copies only) both are restored from disk and mirrored back into shared state whenever the store comes up empty or corrupt. Survives hot reloads and app restarts — unlike L1.
- The Test button runs inside its own `cx.spawn(async acx => …)` so the async fetch never touches a stale sync context; the URL input tracks its value through `Input.on("change")` into view state (`this.urlText`) instead of being read at click time; Copy uses `cx.write_to_clipboard` with a timer-task-driven transient "Copied" label.

## Rebuilding from scratch

1. Scaffold `mods/agent-notify/{mod.json, main.js, logic.js}` per Herdr's AGENTS.md (gpui-kit/gpui-base View + `herdr` module imports only; no HTML/CSS/webview/setTimeout).
2. Implement `logic.js` first — it is pure and unit-testable with plain Node (`package.json` with `"type": "module"`); cover detectType's host/path rules, diffTransitions baseline/catchup/suppression rules, maskUrl and the payload shapes (Slack mrkdwn text; Discord embed colors) before touching UI.
3. Build the chip + dialog in `main.js`; keep all async work inside `cx.spawn` using the task's AsyncContext; add the L1 mirror / L2 disk-backup storage layer — without it, Herdr shared-store key loss silently drops users' channels.
4. Mount a block in a layout (`place: "none"` never auto-docks), run `herdr-app check`, then live-test with a fake agent script emitting OSC 7501 (`printf '\033]7501;state=working\007'` … `blocked`) launched via `herdr-app do tab.new --argv '[…]'` — plain `hc run` sub-agents never appear in `agents()`.

No `keys.json` is needed (the mod declares no keybindings); the palette entry covers keyboard-only access.