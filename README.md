# herdr-agent-notify

Slack / Discord / Telegram alerts for [Herdr](https://herdr.dev) agents: get pinged the moment an agent **needs your answer** (`blocked`) or **finishes its task** (`done`) — straight from a sidebar chip you configure with pasted webhook URLs.

![Agent Alerts intro card](preview.png)

*The image above is the intro card — headline, feature pills and a sample-data mock — and the preview the Herdr gallery shows. The figures in the preview are sample data, not real usage.*

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install this mod: copy `mods/agent-notify/` from `https://github.com/JeongSoonMin/herdr-agent-notify` into `~/.config/herdr-app/mods/`, add a sidebar block for it in your layout, and verify with `herdr-app check`.

## Manual Installation

1. Copy `mods/agent-notify/` → `~/.config/herdr-app/mods/`
2. The mod is `place: "none"` — it only appears where a layout mounts it. Add this block to your layout's sidebar (e.g. under the agent list):

   ```json
   {
     "id": "agent-notify",
     "type": "block",
     "content": { "mod": "agent-notify" },
     "size": { "px": 30 },
     "min": 24,
     "max": 48
   }
   ```

   Even without a layout block, the command palette entry (*Agent alerts settings*) still opens the configuration dialog.
3. Verify: `herdr-app check ~/.config/herdr-app/mods/agent-notify`

## Features

- **Transition detection, not state spam.** Polls the app's agent list every 5 s and only fires on real transitions: `working → blocked` (needs response) and `→ done` (task complete). The same state never re-alerts; `done → idle` (you looked at it) stays silent.
- **Catch-up window.** Changes that happened within the last 15 minutes are announced when the watcher starts — e.g. after an app restart you still learn what you missed.
- **Channel registration by paste.** Open the dialog from the sidebar chip or the command palette, paste a webhook URL: Slack (`hooks.slack.com/services/…`), Discord (`discord.com/api/webhooks/…`) and Telegram (`api.telegram.org/bot…/sendMessage`, plus its Chat ID — the form asks for it) are auto-detected from the host. URLs are masked in the UI (host + token tail; click to reveal the full URL), and each channel row has enable/disable, **Test** (inline result), **Copy** and **Delete** buttons.
- **Platform-native payloads.** Slack gets mrkdwn text; Discord gets a color-coded embed (orange = blocked, green = done); Telegram gets an HTML-formatted bot message — each carrying the agent's app, space/tab and terminal title.
- **Persistent settings.** Channels, toggles and the last-alert label live in Herdr shared state (`agent-notify.channels`, `agent-notify.prefs`, `agent-notify.last`) — they survive restarts, and a module mirror plus a disk backup under `data/agent-notify/` restore them automatically if Herdr's shared store ever drops the keys (observed under concurrent writes).
- **Failure toast & retries.** If a webhook send fails, an app-level toast always lists the failures (a silently dropped alert is worse than noise), and the failed delivery is queued in shared state and re-sent on later polls — up to 3 attempts per event, 12 queued events max.

## Configuration

| Setting | Default | What it does |
|---|---|---|
| Notify on `blocked` | on | Alert when an agent waits for input/permission |
| Notify on `done` | on | Alert when an agent finishes |

## Notes & Limitations

- The watcher runs **inside the Herdr app process** — alerts only fire while Herdr is running.
- **One sender per app.** Several layout copies can be mounted at once; a shared-store lease elects a single watcher, so a transition is never sent twice and the retry queue is never raced. A copy that closes hands the lease over immediately; a crashed one is replaced within a minute.
- Statuses come from the app's agent list (`agents()`): terminals report via OSC 7501 or are tracked as app agents; plain shells without a status never alert.
- Webhook URLs are stored in plaintext in `~/.config/herdr-app/shared.json` (Herdr's shared state) and backed up to `~/.config/herdr-app/data/agent-notify/channels.json` — treat them like any other token. The UI masks them, but anyone with file access can read them.
- Slack, Discord and Telegram are supported out of the box. Another provider (ntfy, Bark, MS Teams…) = one `detectType` branch + one payload builder (+ extra per-channel fields if the service needs them) in `logic.js`.

## Development

`mods/agent-notify/logic.js` is pure ES module logic (no Herdr imports) — detection, diffing, payload building and the retry-queue sanitizer are unit-testable with plain Node:

```sh
node --test tests/   # or: npm test
```

`main.js` holds the gpui-kit View (sidebar chip + settings dialog) and the `cx.spawn` polling loop. After any edit, run `herdr-app check mods/agent-notify` — saving a broken file keeps the previous version running but flags it in `herdr-app status`.