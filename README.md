# herdr-agent-alerts

Slack / Discord webhook alerts for [Herdr](https://herdr.dev) agents: get pinged the moment an agent **needs your answer** (`blocked`) or **finishes its task** (`done`) — straight from a sidebar chip you configure with pasted webhook URLs.

![Agent Alerts settings](preview.png)

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install this mod: copy `mods/agent-alerts/` from `https://github.com/JeongSoonMin/herdr-agent-alerts` into `~/.config/herdr-app/mods/`, add a sidebar block for it in your layout, and verify with `herdr-app check`.

## Manual Installation

1. Copy `mods/agent-alerts/` → `~/.config/herdr-app/mods/`
2. The mod is `place: "none"` — it only appears where a layout mounts it. Add this block to your layout's sidebar (e.g. under the agent list):

   ```json
   {
     "id": "agent-alerts",
     "type": "block",
     "content": { "mod": "agent-alerts" },
     "size": { "px": 30 },
     "min": 24,
     "max": 48
   }
   ```

   Even without a layout block, the command palette entry (**에이전트 알림 설정** / *Agent alerts settings*) still opens the configuration dialog.
3. Verify: `herdr-app check ~/.config/herdr-app/mods/agent-alerts`

## Features

- **Transition detection, not state spam.** Polls the app's agent list every 5 s and only fires on real transitions: `working → blocked` (needs response) and `→ done` (task complete). The same state never re-alerts; `done → idle` (you looked at it) stays silent.
- **Catch-up window.** Changes that happened within the last 15 minutes are announced when the watcher starts — e.g. after an app restart you still learn what you missed.
- **Channel registration by paste.** Open the dialog from the sidebar chip or the command palette, paste a webhook URL: Slack (`hooks.slack.com/services/…`) and Discord (`discord.com/api/webhooks/…`) are auto-detected from the host. URLs are masked in the UI (token tail only), each channel has enable/disable, **Test**, and delete.
- **Platform-native payloads.** Slack gets mrkdwn text; Discord gets a color-coded embed (orange = blocked, green = done) with agent name, app/program, status and elapsed time.
- **Persistent settings.** Channels, toggles and the last-alert label live in Herdr shared state (`agent-alerts.channels`, `agent-alerts.prefs`, `agent-alerts.last`) — they survive restarts and are visible on the sidebar chip.
- **Failure toast (optional).** If a webhook send fails, an app-level toast lists the failures; disable it in settings.

## Configuration

| Setting | Default | What it does |
|---|---|---|
| Notify on `blocked` | on | Alert when an agent waits for input/permission |
| Notify on `done` | on | Alert when an agent finishes |
| Toast on send failure | off | Also show an in-app toast when a webhook call fails |

## Notes & Limitations

- The watcher runs **inside the Herdr app process** — alerts only fire while Herdr is running.
- Statuses come from the app's agent list (`agents()`): terminals report via OSC 7501 or are tracked as app agents; plain shells without a status never alert.
- Webhook URLs are stored in plaintext in `~/.config/herdr-app/shared.json` (Herdr's shared state) — treat them like any other token. The UI masks them, but anyone with file access can read them.
- Only Slack and Discord incoming webhooks are supported (no generic SNS APIs). Adding another provider = one `detectType` branch + one payload builder in `logic.js`.

## Development

`mods/agent-alerts/logic.js` is pure ES module logic (no Herdr imports) — detection, diffing and payload building are unit-testable with plain Node:

```js
import { detectType, diffTransitions, buildSlackPayload } from "./logic.js";
```

`main.js` holds the gpui-kit View (sidebar chip + settings dialog) and the `cx.spawn` polling loop. After any edit, run `herdr-app check mods/agent-alerts` — saving a broken file keeps the previous version running but flags it in `herdr-app status`.