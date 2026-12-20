import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { agents, appHome, checking, closeOverlay, notify, openOverlay, props, readTextFile, run, setShared, shared, theme, writeTextFile } from "herdr";
import {
  detectType, maskUrl, diffTransitions, payloadFor, buildTestPayload, postJson, statusLabel, formatElapsed,
  sanitizeRetries, summarizeFailures, RETRY_MAX_TRIES, POST_TIMEOUT_MS,
} from "./logic.js";

const CHANNELS_KEY = "agent-notify.channels";
const PREFS_KEY = "agent-notify.prefs";
// Documented key name (RECIPE.md). Pre-rename installs wrote "agent-notifylast" — migrated once below.
const LAST_KEY = "agent-notify.last";
const LEGACY_LAST_KEY = "agent-notif" + "ylast"; // pre-rename shared key, kept for migration only
const RETRIES_KEY = "agent-notif" + "y.retries"; // bounded retry queue for failed webhook sends
const POLL_MS = 5000;
const CATCHUP_MS = 15 * 60 * 1000;
const TYPE_LABEL = { slack: "Slack", discord: "Discord", telegram: "Telegram" };
// Watcher leader election: several copies of this mod can be mounted at once
// (two layouts, or a panel plus a block) and each copy's watcher would send the
// same transition and race on the retry queue. Only the shared-lease holder
// watches. setShared re-renders every mod, so the heartbeat is deliberately
// infrequent; a holder that dies uncleanly leaves a lease that goes stale after
// LEASE_TTL_MS and another copy claims it.
const LEASE_KEY = "agent-notif" + "y.watcher";
const LEASE_TTL_MS = 60_000;
const LEASE_HEARTBEAT_MS = 20_000;

// Module scope is shared by every copy of this version (and dies on reload):
// a live mirror lets any copy self-heal the channels key if the store loses it.
let channelMirror = null;

// L2 backup on disk: the shared store has been observed to drop these keys under
// concurrent writes (reproduced live 2026-12-11), so keep a copy in
// data/agent-notify/channels.json and restore from it whenever the store comes up
// empty. Survives hot reloads and app restarts, unlike the module-scope mirror.
// The paths resolve lazily: appHome() is a host call and module scope must stay
// side-effect free (keep host calls out of module top level), so nothing here
// runs before init/save.
let BACKUP_FILE = null;
let PREFS_BACKUP_FILE = null;
let backupPathsReady = false;
function ensureBackupPaths() {
  if (backupPathsReady) return;
  backupPathsReady = true;
  try {
    BACKUP_FILE = `${appHome()}/data/agent-notify/channels.json`;
    PREFS_BACKUP_FILE = `${BACKUP_FILE.replace(/channels\.json$/, "prefs.json")}`;
  } catch { /* no backup path */ }
}
let backupLast = null; // last content we wrote, used as the CAS "expected" value

function saveBackup(channels) {
  ensureBackupPaths();
  if (!BACKUP_FILE) return;
  const text = JSON.stringify(channels, null, 1);
  Promise.resolve()
    .then(() => writeTextFile(BACKUP_FILE, text, backupLast))
    .then(() => { backupLast = text; })
    .catch(() => {
      // CAS mismatch (file changed under us): resync from disk so the next save matches.
      readTextFile(BACKUP_FILE)
        .then((cur) => { backupLast = cur ?? null; })
        .catch(() => {});
    });
}

// Prefs get the same treatment — the store drops these keys too (reproduced live:
// a PREF write was gone from reads 12ms later), so mirror + back them up as well.
let prefsMirror = null;
let prefsLast = null;

function savePrefsBackup(prefs) {
  ensureBackupPaths();
  if (!PREFS_BACKUP_FILE) return;
  const text = JSON.stringify(prefs, null, 1);
  Promise.resolve()
    .then(() => writeTextFile(PREFS_BACKUP_FILE, text, prefsLast))
    .then(() => { prefsLast = text; })
    .catch(() => {
      readTextFile(PREFS_BACKUP_FILE)
        .then((cur) => { prefsLast = cur ?? null; })
        .catch(() => {});
    });
}

function getChannels() {
  const v = shared(CHANNELS_KEY);
  const ok = Array.isArray(v) ? v.filter((c) => c && typeof c.url === "string") : [];
  if (ok.length > 0) {
    channelMirror = ok;
    return ok;
  }
  if (channelMirror && channelMirror.length > 0) {
    // Serve the mirror without re-writing the store: the shared store has been
    // observed dropping this key every ~5s, so heal-on-read would just churn.
    // The disk backup (L2) covers restarts; module scope is shared by all copies.
    return [...channelMirror];
  }
  return ok;
}

function saveChannels(list) {
  channelMirror = list;
  setShared(CHANNELS_KEY, list);
  saveBackup(list); // L2: keep the disk copy in sync on every mutation
}

// The shared store has been observed mixing values across this mod's keys (a channels
// array showed up under the prefs key, live 2026-12-12), so never trust a raw read:
// keep only the two known boolean prefs. Send-failure toasts are unconditional
// (a silently dropped alert is worse than noise) — there is no toast preference.
function sanitizePrefs(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  if (typeof v.blocked === "boolean") out.blocked = v.blocked;
  if (typeof v.done === "boolean") out.done = v.done;
  return out;
}

function getPrefs() {
  const clean = sanitizePrefs(shared(PREFS_KEY));
  if (clean && Object.keys(clean).length > 0) {
    prefsMirror = clean;
    return { blocked: true, done: true, ...clean };
  }
  // Store lost or corrupted the key: fall back to the module mirror so toggles stick.
  const m = sanitizePrefs(prefsMirror);
  if (m && Object.keys(m).length > 0) {
    return { blocked: true, done: true, ...m }; // no heal-write: avoid churn against a broken store
  }
  return { blocked: true, done: true };
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export default class AgentAlerts extends View {
  init(_props, cx) {
    this.p = props() ?? {};
    this.isOverlay = Boolean(this.p.overlay);
    // L2: if the shared store lost our channels/prefs but the disk backups have them, restore.
    if (!checking()) ensureBackupPaths();
    if (!checking() && BACKUP_FILE) {
      cx.spawn(async (scx) => {
        let changed = false;
        try {
          const text = await readTextFile(BACKUP_FILE);
          if (text) {
            backupLast = text;
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed) && parsed.length > 0) {
              const cur = shared(CHANNELS_KEY);
              const curOk = Array.isArray(cur) ? cur.filter((c) => c && typeof c.url === "string") : [];
              if (curOk.length === 0) { // store missing or corrupted
                channelMirror = parsed;
                setShared(CHANNELS_KEY, parsed);
                // Restored telegram channels need their chat-id inputs before
                // the next render — render never creates InputStates.
                if (this.isOverlay) for (const ch of parsed) this.ensureChatInput(ch);
                changed = true;
              }
            }
          }
        } catch { /* best effort */ }
        try {
          const text = await readTextFile(PREFS_BACKUP_FILE);
          if (text) {
            prefsLast = text;
            const clean = sanitizePrefs(JSON.parse(text));
            if (clean && Object.keys(clean).length > 0) {
              const cur = sanitizePrefs(shared(PREFS_KEY));
              if (!cur || Object.keys(cur).length === 0) { // store missing or corrupted
                prefsMirror = clean;
                setShared(PREFS_KEY, clean);
                changed = true;
              }
            }
          }
        } catch { /* best effort */ }
        if (changed) { try { scx.notify(); } catch { /* view gone */ } }
      });
    }
    this.testState = {}; // channel id -> { ok, msg } (in-memory, dialog copy only)
    this.chatInputs = {}; // telegram channel id -> InputState for the inline chat-id edit
    this.showFull = {}; // channel id -> show the full URL instead of the masked one
    this.copiedId = null; // channel id whose URL was just copied (transient label)
    this.addError = "";
    if (this.isOverlay) {
      this.urlInput = InputState.new({
        value: "",
        placeholder: "https://hooks.slack.com/services/…  ·  https://discord.com/api/webhooks/…  ·  https://api.telegram.org/bot…/sendMessage",
      });
      this.urlText = "";
      this.urlInput.on("change", (_e, cx) => {
        this.urlText = this.urlInput.value();
        this.addError = "";
        cx.notify();
      });
      this.urlInput.on("submit", (_e, cx) => this.addChannel(cx));
      // Telegram channels need a chat id next to the bot URL — second field in the add form.
      this.chatIdInput = InputState.new({
        value: "",
        placeholder: "Chat ID — e.g. 123456789 or -1001234567890",
      });
      this.chatIdText = "";
      this.chatIdInput.on("change", (_e, cx) => {
        this.chatIdText = this.chatIdInput.value();
        this.addError = "";
        cx.notify();
      });
      // Telegram chat-id inputs are created here (init), in the disk-restore
      // path and in addChannel — never inside render (InputState.new needs a
      // live host call).
      for (const ch of getChannels()) this.ensureChatInput(ch);
      this.handle = cx.focus_handle();
      if (!checking()) {
        this.urlInput.focus();
        cx.timer.after(200, () => this.urlInput?.focus());
      }
    } else if (!checking()) {
      // One-time migration: LAST_KEY was renamed "agent-notifylast" -> the
      // documented "agent-notify.last". There is no delete API, so the legacy
      // key is nulled after copying (null reads as absent everywhere).
      try {
        const legacy = shared(LEGACY_LAST_KEY);
        if (legacy != null && shared(LAST_KEY) == null) {
          setShared(LAST_KEY, legacy);
          setShared(LEGACY_LAST_KEY, null);
        }
      } catch { /* best effort */ }
      // The watcher lives only in the layout-mounted copy; overlay copies and
      // `herdr-app check` must not spawn it (no stranded tasks). When several
      // layout copies are mounted at once, the shared lease in startWatcher
      // elects a single sender — no duplicate webhooks.
      this.startWatcher(cx);
    }
  }

  close() {
    try { this.watcherTask?.cancel?.(); } catch { /* task may already be gone */ }
    this.watcherTask = null;
    if (this.leaseId) {
      // Hand the lease over at once so another mounted copy takes over on its
      // next tick instead of waiting out the TTL.
      try { setShared(LEASE_KEY, null); } catch { /* app quitting */ }
      this.leaseId = null;
    }
    if (this.urlInput) {
      this.urlInput.release();
      this.urlInput = null;
    }
    if (this.chatIdInput) {
      this.chatIdInput.release();
      this.chatIdInput = null;
    }
    for (const inp of Object.values(this.chatInputs ?? {})) { try { inp?.release?.(); } catch {} }
    this.chatInputs = {};
  }

  // ---------------------------------------------------------------- watcher

  startWatcher(cx) {
    let prev = {};
    this.leaseId = null;
    this.leaseBeat = 0;
    this.watcherTask = cx.spawn(async (cx) => {
      for (;;) {
        await cx.sleep(POLL_MS);
        try {
          // Leader election (see LEASE_KEY above): stand down when another copy
          // holds a fresh lease, claim a stale one, and heartbeat while holding.
          const now = Date.now();
          const lease = shared(LEASE_KEY);
          if (this.leaseId && lease?.id !== this.leaseId) {
            this.leaseId = null; // another copy claimed — stand down
            prev = {};
            continue;
          }
          if (!this.leaseId) {
            const stale = !lease || typeof lease.ts !== "number" || now - lease.ts > LEASE_TTL_MS;
            if (!stale) continue;
            this.leaseId = `w${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            this.leaseBeat = now;
            setShared(LEASE_KEY, { id: this.leaseId, ts: now });
            prev = {};
            // Two copies claiming at once: last write wins. Skip this tick so the
            // race settles — the loser sees the foreign id above and stands down.
            continue;
          }
          if (now - this.leaseBeat >= LEASE_HEARTBEAT_MS) {
            this.leaseBeat = now;
            setShared(LEASE_KEY, { id: this.leaseId, ts: now });
          }

          const prefs = getPrefs();
          const channels = getChannels().filter((c) => c.enabled !== false);
          const list = agents();
          const { events, next } = diffTransitions(prev, list, {
            now: Date.now(),
            catchupMs: CATCHUP_MS,
            blocked: prefs.blocked,
            done: prefs.done,
          });
          prev = next;

          // Deliverables this tick: queued retries first (bounded, from the
          // shared store), then freshly detected transitions. One item pairs an
          // event with the channels that still owe it a delivery.
          const byId = new Map(channels.map((c) => [c.id, c]));
          const priorQueue = sanitizeRetries(shared(RETRIES_KEY));
          const batch = [];
          for (const item of priorQueue) {
            const owed = item.chIds.filter((id) => byId.has(id));
            if (owed.length > 0) batch.push({ ev: item.ev, chIds: owed, tries: item.tries });
          }
          if (channels.length > 0) {
            for (const ev of events) batch.push({ ev, chIds: channels.map((c) => c.id), tries: 1 });
          }

          if (events.length > 0) {
            const last = events[events.length - 1];
            setShared(LAST_KEY, {
              ts: Date.now(),
              label: `${statusLabel(last.to)} · ${last.agent.app || "agent"}`,
              status: last.to ?? null,
              pane: last.pane ?? null,
              address: last.address ?? null,
            });
          }

          if (batch.length > 0 || priorQueue.length > 0) {
            const failures = [];
            const stillOwed = [];
            for (const item of batch) {
              const failedIds = [];
              for (const id of item.chIds) {
                const ch = byId.get(id);
                if (!ch) continue; // channel removed/disabled meanwhile — drop it
                if (!detectType(ch.url)) {
                  // The shared store has been observed mixing values across keys —
                  // never POST to a URL that no longer has a webhook shape.
                  failures.push(`${ch.type}: URL no longer valid`);
                  failedIds.push(id);
                  continue;
                }
                if (ch.type === "telegram" && !String(ch.chatId ?? "").trim()) {
                  // Fail clearly instead of an opaque HTTP 400 from the Bot API.
                  failures.push("telegram: missing chat id");
                  failedIds.push(id);
                  continue;
                }
                try {
                  // The runtime fetch has no abort option, so bound each send with
                  // a race against this task's timer (postJson's AbortSignal path
                  // only helps under Node). A lost race just records a failure and
                  // queues a retry; the orphaned promise is observed by Promise.race.
                  const res = await Promise.race([
                    postJson(fetch, ch.url, payloadFor(ch.type, item.ev, ch.chatId)),
                    cx.sleep(POST_TIMEOUT_MS).then(() => {
                      throw new Error(`timeout after ${POST_TIMEOUT_MS}ms`);
                    }),
                  ]);
                  if (!res.ok) {
                    failures.push(`${ch.type} HTTP ${res.status}${res.text ? ` — ${res.text.slice(0, 48)}` : ""}`);
                    failedIds.push(id);
                  }
                } catch (e) {
                  failures.push(`${ch.type} ${String(e?.message ?? e).slice(0, 60)}`);
                  failedIds.push(id);
                }
              }
              if (failedIds.length > 0 && item.tries < RETRY_MAX_TRIES) {
                stillOwed.push({ ev: item.ev, chIds: failedIds, tries: item.tries + 1 });
              }
            }
            // Persist the queue ([] clears it; absent/corrupt key = empty, no migration).
            setShared(RETRIES_KEY, stillOwed);
            if (failures.length > 0) {
              // Send failures are exceptional: always surface them — a silently
              // dropped alert is worse than noise. summarizeFailures collapses
              // repeats ("telegram: missing chat id ×2").
              notify({ title: "Alert send failed", body: summarizeFailures(failures), level: "error", timeout: 8000 });
            }
          }
          cx.notify();
        } catch (e) {
          // A replaced/closed build throws on the next cx use: end the loop.
          const msg = String(e?.message ?? e);
          if (/no longer valid|reloaded|closed/i.test(msg)) break;
        }
      }
    });
  }

  // ------------------------------------------------------------- settings

  openSettings() {
    openOverlay({ mod: "agent-notify", kind: "dialog", width: 480, height: 560 });
  }

  addChannel(cx) {
    const fail = (message) => {
      // The dialog copy has no watcher to re-render it — without an explicit
      // notify the error would never appear on screen.
      this.addError = message;
      try { cx?.notify(); } catch { /* view gone */ }
    };
    const url = (this.urlText ?? "").trim();
    if (!url) return;
    const type = detectType(url);
    if (!type) {
      fail("Not a valid https Slack, Discord or Telegram webhook URL.");
      return;
    }
    let chatId = "";
    if (type === "telegram") {
      // The bot URL alone can't address a chat — the id is part of the record.
      chatId = (this.chatIdText ?? "").trim();
      if (!chatId) {
        fail("Telegram also needs a Chat ID (open your chat with the bot, then ask @userinfobot for its id).");
        return;
      }
    }
    const channels = getChannels();
    if (channels.some((c) => c.url === url)) {
      fail("This URL is already registered.");
      return;
    }
    const rec = { id: newId(), type, url, enabled: true };
    if (type === "telegram") rec.chatId = chatId;
    channels.push(rec);
    saveChannels(channels);
    // InputState.new belongs in init/event handlers, never in render — the
    // telegram row's chat-id input is created here (and in init/restore).
    if (type === "telegram") this.ensureChatInput(rec);
    this.urlInput?.set_value("");
    this.urlText = "";
    this.chatIdInput?.set_value("");
    this.chatIdText = "";
    this.addError = "";
  }

  /** Create (once) the inline telegram chat-id input for a channel. */
  ensureChatInput(ch) {
    if (!ch || ch.type !== "telegram") return null;
    this.chatInputs = this.chatInputs ?? {};
    if (this.chatInputs[ch.id]) return this.chatInputs[ch.id];
    const inp = InputState.new({ value: String(ch.chatId ?? ""), placeholder: "Chat ID — Enter to save" });
    inp.on("submit", () => this.setChatId(ch.id));
    this.chatInputs[ch.id] = inp;
    return inp;
  }

  removeChannel(id) {
    saveChannels(getChannels().filter((c) => c.id !== id));
    delete this.testState[id];
    try { this.chatInputs?.[id]?.release(); } catch {} // telegram chat-id input, if any
    delete this.chatInputs?.[id];
  }

  /** Commit an inline Telegram chat-id edit (Enter in the row's small input). */
  setChatId(id) {
    const val = String(this.chatInputs?.[id]?.value?.() ?? "").trim();
    const channels = getChannels().map((c) => (c.id === id ? { ...c, chatId: val } : c));
    saveChannels(channels); // setShared re-renders everything — no cx needed
  }

  toggleChannel(id) {
    const channels = getChannels().map((c) => (c.id === id ? { ...c, enabled: c.enabled === false } : c));
    saveChannels(channels);
  }

  // Runs inside cx.spawn so the AsyncContext stays valid across the fetch.
  async testChannel(id, acx) {
    const ch = getChannels().find((c) => c.id === id);
    if (!ch) return;
    this.testState[id] = { ok: null, msg: "Sending…" };
    try {
      // The same bounded race as the watcher's sends: the runtime fetch has no
      // abort option, so a black-hole endpoint must not leave "Sending…" forever.
      const res = await Promise.race([
        postJson(fetch, ch.url, buildTestPayload(ch.type, ch.chatId)),
        acx.sleep(POST_TIMEOUT_MS).then(() => {
          throw new Error(`timeout after ${POST_TIMEOUT_MS}ms`);
        }),
      ]);
      this.testState[id] = res.ok
        ? { ok: true, msg: `OK (HTTP ${res.status})` }
        : { ok: false, msg: `Failed (HTTP ${res.status})${res.text ? ` — ${res.text.slice(0, 60)}` : ""}` };
    } catch (e) {
      this.testState[id] = { ok: false, msg: `Failed: ${String(e?.message ?? e).slice(0, 60)}` };
    }
    try { acx.notify(); } catch { /* view gone */ }
  }

  startTest(id, cx) {
    // The click's sync cx is only valid for this frame; hand the work to a task.
    cx.spawn(async (acx) => { await this.testChannel(id, acx); });
  }

  toggleShowFull(id) {
    this.showFull = this.showFull ?? {};
    this.showFull[id] = !this.showFull[id];
  }

  copyUrl(id, url, cx) {
    try { cx.write_to_clipboard(url); } catch { /* clipboard unavailable */ }
    this.copiedId = id;
    if (!cx) return;
    try { cx.notify(); } catch { /* view gone */ }
    // The click's sync cx only lives for this frame; the timer task owns its own.
    cx.spawn(async (acx) => {
      await acx.sleep(1600);
      if (this.copiedId === id) {
        this.copiedId = null;
        try { acx.notify(); } catch { /* view gone */ }
      }
    });
  }

  setPref(key, value, cx) {
    const next = { ...getPrefs(), [key]: value };
    prefsMirror = next;
    setShared(PREFS_KEY, next);
    savePrefsBackup(next); // L2: disk copy survives store loss and restarts
    if (cx) { try { cx.notify(); } catch { /* view gone */ } }
  }

  // ------------------------------------------------------------------ view

  button(t, id, text, primary, action, small = false) {
    return h_flex()
      .id(id)
      .h(small ? 24 : 30)
      .px(small ? 9 : 13)
      .items_center()
      .rounded(8)
      .border_1()
      .border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(small ? 11 : 12.5)
      .font_medium()
      .cursor_pointer()
      .hover((s) => s.opacity(0.88))
      .on_click(action)
      .child(text);
  }

  toggleRow(t, label, on, action) {
    return h_flex()
      .items_center()
      .gap(8)
      .py(5)
      .cursor_pointer()
      .hover((s) => s.opacity(0.9))
      .on_click(action)
      .child(div().flex_1().text_size(12.5).child(label))
      .child(
        h_flex()
          .px(8).h(20).items_center().rounded(6)
          .bg(on ? t.accent : t.raised)
          .text_color(on ? t.solid_foreground : t.dim)
          .text_size(10.5)
          .child(on ? "On" : "Off"),
      );
  }

  renderChip(t) {
    const channels = getChannels();
    const enabled = channels.filter((c) => c.enabled !== false).length;
    const last = shared(LAST_KEY);
    // LLMon-header style single row: status square + title + compact summary
    // badge on the left, ghost icon button on the right. The freshest event wins
    // the badge; everything else lives in the tooltip.
    const freshLast = Boolean(last?.label) && Date.now() - (last.ts ?? 0) < CATCHUP_MS;
    // Only a fresh alert carrying pane/address makes the row actionable.
    const actionable = freshLast && Boolean(last.pane || last.address);
    const badge = freshLast
      ? `${last.label} · ${formatElapsed(last.ts, Date.now())}`
      : enabled > 0 ? "watching" : "off";
    const tipParts = ["Agent alerts — Slack/Discord/Telegram webhook when an agent needs a response or finishes"];
    tipParts.push(enabled > 0 ? `${enabled} channel${enabled === 1 ? "" : "s"} watching` : "No channels yet");
    if (last?.label) tipParts.push(`Last: ${last.label} · ${formatElapsed(last.ts, Date.now())}`);
    return h_flex()
      .id("agent-notify-chip")
      .size_full()
      .min_h(35)
      .px(12)
      .items_center()
      .justify_between()
      .gap(6)
      .rounded(6)
      .text_size(11.5)
      .font_medium()
      .text_color(t.dim)
      // No hover wash by design; the pointer cursor appears only while the row is
      // actionable, so the waiting state looks and acts inert.
      .when(actionable, (el) => el.cursor_pointer())
      // Row click jumps to the alerted terminal AND dismisses it: clearing
      // agent-notify.last returns the badge to "watching"/"off", so the row is no
      // longer clickable until the next real alert (setShared re-renders all).
      // In the waiting state the click deliberately does nothing.
      .on_click((_e, cx) => {
        const l = shared(LAST_KEY);
        if (!l?.label || !l.ts || Date.now() - l.ts >= CATCHUP_MS) return;
        try {
          if (l.pane) run("pane.focus", { pane: l.pane });
          else if (l.address) run("pane.focus", { terminal: l.address });
        } catch {}
        // Clear + explicit repaint: the badge flips back to watching immediately.
        try { setShared(LAST_KEY, null); } catch {}
        try { cx?.notify(); } catch {}
      })
      .tooltip(tipParts.join(" · "))
      .child(
        h_flex().gap(6).min_w(0).items_center()
          .child(div().w(6).h(6).flex_none().rounded(3)
            .bg(enabled > 0 ? (t.ansi2 ?? t.accent ?? t.foreground) : t.dim))
          .child(div().flex_none().truncate().child("Agent alerts"))
          .child(div().flex_1().min_w(0).text_size(11).truncate()
            .text_color(freshLast || enabled > 0 ? (t.muted ?? t.dim) : t.dim)
            .child(badge)),
      )
      .child(
        h_flex().flex_none().h(20).px(6).items_center().justify_center().rounded(5)
          .text_size(11).text_color(t.dim)
          // Ghost buttons keep a subtle hover wash (same as LLMon header actions);
          // the row itself intentionally has none.
          .hover((s) => s.bg(t.hover))
          .cursor_pointer()
          .tooltip("Open Agent alerts settings")
          // The ↗ button is the only affordance that opens the settings dialog.
          .on_click((_e, cx) => { try { cx?.stop_propagation?.(); } catch {} this.openSettings(); })
          .child("↗"),
      );
  }

  renderSettings(t) {
    const p = props() ?? {};
    const prefs = getPrefs();
    const channels = getChannels();
    const detected = detectType(this.urlText ?? "");
    const self = this;

    const channelRow = (ch) => {
      const ts = this.testState[ch.id];
      const full = Boolean(this.showFull[ch.id]);
      // Click the URL to swap between the masked form and the full URL (wraps).
      const urlLabel = full
        ? div().flex_1().min_w(0).text_size(10.5).text_color(t.dim)
            .cursor_pointer().tooltip("Click to hide the full URL")
            .on_click((_e, cx) => { self.toggleShowFull(ch.id); try { cx.notify(); } catch {} })
            .child(ch.url)
        : div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate()
            .cursor_pointer().tooltip("Click to show the full URL")
            .on_click((_e, cx) => { self.toggleShowFull(ch.id); try { cx.notify(); } catch {} })
            .child(maskUrl(ch.url));
      return v_flex()
        .gap(2)
        .py(6)
        .border_b_1()
        .border_color(t.border)
        .child(h_flex().items_center().gap(8)
          .child(h_flex().px(7).h(19).items_center().rounded(5)
            .bg(ch.type === "slack" ? t.accent : t.raised)
            .text_color(ch.type === "slack" ? t.solid_foreground : t.foreground)
            .text_size(10).font_medium()
            .child(TYPE_LABEL[ch.type] ?? ch.type))
          .child(urlLabel)
          .child(this.button(t, `aa-toggle-${ch.id}`, ch.enabled === false ? "Off" : "On", ch.enabled !== false, (_e, cx) => { self.toggleChannel(ch.id); try { cx.notify(); } catch {} }, true))
          .child(this.button(t, `aa-test-${ch.id}`, "Test", false, (_e, cx) => self.startTest(ch.id, cx), true))
          .child(this.button(t, `aa-copy-${ch.id}`, this.copiedId === ch.id ? "Copied" : "Copy", false, (_e, cx) => self.copyUrl(ch.id, ch.url, cx), true))
          .child(this.button(t, `aa-del-${ch.id}`, "Delete", false, (_e, cx) => { self.removeChannel(ch.id); try { cx.notify(); } catch {} }, true)))
        // Telegram rows carry a chat id: editable inline (Enter commits), red border when missing.
        // The InputState is created in init/restore/addChannel (never in render —
        // InputState.new needs a live host call); a channel that somehow has no
        // input degrades to read-only text instead of crashing the dialog.
        .when(ch.type === "telegram", (el) => {
          const inp = self.chatInputs?.[ch.id];
          return el.child(h_flex().gap(6).items_center()
            .child(div().text_size(10).text_color(t.dim).child("Chat ID"))
            .child(inp
              ? Input.new(inp)
                  .h(26).flex_1().px(8).rounded(7).border_1()
                  .border_color(String(ch.chatId ?? "").trim() ? t.input : t.blocked)
                  .bg(t.background)
                  .text_size(11)
              : div().flex_1().h(26).px(8).rounded(7).text_size(11)
                  .text_color(String(ch.chatId ?? "").trim() ? t.dim : t.blocked)
                  .child(String(ch.chatId ?? "").trim() || "missing — reopen settings")));
        })
        .when(Boolean(ts?.msg), (el) => el.child(
          div().text_size(10).text_color(ts.ok === true ? t.done : ts.ok === false ? t.blocked : t.dim)
            .child(ts.msg),
        ));
    };

    return v_flex()
      .id("agent-notify-settings")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          // Esc may also close the dialog host-side; a second close on a gone
          // overlay throws — the first one wins either way.
          if (p.overlay) { try { closeOverlay(p.overlay); } catch { /* already closed */ } }
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .p(16)
      .bg(t.popover)
      .text_color(t.foreground)
      // header
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(14.5).font_semibold().child("Agent alerts"))
        .child(this.button(t, "aa-close", "Close", false, () => { if (p.overlay) { try { closeOverlay(p.overlay); } catch { /* already closed */ } } }, true)))
      .child(div().pt(4).pb(8).text_size(10.5).text_color(t.dim)
        .child("Sends to your channels when an agent needs a response or finishes a task. Watches while the Herdr app is running."))
      // prefs
      .child(div().pb(4).text_size(11.5).font_medium().text_color(t.dim).child("Notifications"))
      .child(this.toggleRow(t, "Alert on blocked (needs response)", prefs.blocked !== false, (_e, cx) => this.setPref("blocked", prefs.blocked === false, cx)))
      .child(this.toggleRow(t, "Alert on done (task complete)", prefs.done !== false, (_e, cx) => this.setPref("done", prefs.done === false, cx)))
      // channels
      .child(div().pt(10).pb(4).text_size(11.5).font_medium().text_color(t.dim)
        .child(`Channels (${channels.length})`))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .when(channels.length === 0, (el) => el.child(
          div().py(8).text_size(11.5).text_color(t.dim)
            .child("No channels yet. Paste a webhook URL below to add one."),
        ))
        .children(channels.map(channelRow)))
      // add form
      .child(div().pt(10).pb(4).text_size(11.5).font_medium().text_color(t.dim).child("Add channel"))
      .child(Input.new(this.urlInput)
        .h(34).px(10).rounded(9).border_1()
        .border_color(this.addError ? t.blocked : t.input)
        .bg(t.background)
        .text_size(12))
      // Telegram needs a second field: which chat the bot should message.
      .when(detected === "telegram", (el) => el.child(
        div().pt(6).child(Input.new(this.chatIdInput)
          .h(30).px(9).rounded(8).border_1()
          .border_color(t.input)
          .bg(t.background)
          .text_size(12)),
      ))
      .child(div().pt(5).text_size(10.5)
        .text_color(this.addError ? t.blocked : t.dim)
        .child(this.addError || (detected === "telegram"
          ? "Detected: Telegram webhook — the chat id below is required (ask @userinfobot in your bot chat for it)."
          : detected
            ? `Detected: ${TYPE_LABEL[detected] ?? detected} webhook`
            : "Slack, Discord and Telegram are auto-detected from the URL host.")))
      .child(h_flex().pt(10).justify_end()
        .child(this.button(t, "aa-add", "Add", true, (_e, cx) => this.addChannel(cx))));
  }

  render() {
    const t = theme();
    if (this.isOverlay) return this.renderSettings(t);
    return this.renderChip(t);
  }
}