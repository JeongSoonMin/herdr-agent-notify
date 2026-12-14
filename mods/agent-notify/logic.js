// Pure logic for the agent-alerts mod: no "herdr" imports, so it can be
// unit-tested under plain Node. Side-effecting code lives in main.js.

export const STATUS_LABEL = {
  blocked: "Needs response",
  done: "Task done",
  working: "Working",
  idle: "Idle",
};

export function statusLabel(status) {
  return STATUS_LABEL[status] ?? status ?? "?";
}

/** Channel detection from a webhook URL: "slack" | "discord" | "telegram" | null. */
export function detectType(url) {
  if (typeof url !== "string") return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "hooks.slack.com") return "slack";
  if ((host === "discord.com" || host === "discordapp.com" || host === "ptb.discord.com")
    && u.pathname.startsWith("/api/webhooks/")) return "discord";
  // Telegram: the bot token lives in the path (/bot<token>/sendMessage), so a plain
  // host match suffices — a malformed path just fails loudly at send time.
  if (host === "api.telegram.org") return "telegram";
  return null;
}

/** Display-safe form of a webhook URL: origin + last few chars of the secret token. */
export function maskUrl(url) {
  if (typeof url !== "string") return "";
  try {
    const u = new URL(url.trim());
    // Telegram hides its bot token in a path segment — never surface it; show the
    // host plus only the last few chars of the token.
    if (u.hostname.toLowerCase() === "api.telegram.org") {
      const m = u.pathname.match(/^\/bot([^/]+)/);
      return m ? `${u.host}/bot…${m[1].slice(-4)}` : u.host;
    }
    const segs = u.pathname.split("/").filter(Boolean);
    const tail = segs.length > 0 ? segs[segs.length - 1] : "";
    const shown = tail.length > 6 ? `…${tail.slice(-6)}` : (tail ? `…${tail}` : "");
    return `${u.host}${shown}`;
  } catch {
    return url.length > 40 ? `${url.slice(0, 37)}…` : url;
  }
}

/** Stable identity for an agent across polls. */
export function agentKey(a) {
  if (!a) return "?";
  return a.pane || a.address || `${a.space ?? "?"}/${a.tab ?? "?"}`;
}

export function formatElapsed(since, now) {
  if (!since || !now) return "";
  const s = Math.max(0, Math.round((now - since) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function makeEvent(a, from, to, now) {
  return {
    key: agentKey(a),
    pane: a.pane ?? null,
    address: a.address ?? null,
    from,
    to,
    since: a.since ?? null,
    now,
    agent: {
      app: a.app ?? null,
      title: a.title ?? "",
      space_name: a.space_name ?? "",
      tab_name: a.tab_name ?? "",
      status: to,
    },
  };
}

/**
 * Diff the current agents() list against the previous snapshot.
 * Emits an event only for transitions INTO blocked/done (and for first-seen
 * agents whose state changed within catchupMs — e.g. right after an app restart).
 * `prev`/`next` map agentKey -> {status, since, seq}.
 */
export function diffTransitions(prev, list, opts = {}) {
  const now = opts.now ?? Date.now();
  const catchupMs = opts.catchupMs ?? 15 * 60 * 1000;
  const wantBlocked = opts.blocked !== false;
  const wantDone = opts.done !== false;
  const events = [];
  const next = {};
  for (const a of list ?? []) {
    if (!a) continue;
    const key = agentKey(a);
    next[key] = { status: a.status, since: a.since ?? null, seq: a.seq ?? 0 };
    const before = prev?.[key];
    const alertable = a.status === "blocked" || a.status === "done";
    if (!before) {
      // Baseline silently; but catch up on states that changed very recently.
      if (alertable && a.since && now - a.since <= catchupMs) {
        events.push(makeEvent(a, null, a.status, now));
      }
      continue;
    }
    if (a.status !== before.status && alertable) {
      if (a.status === "blocked" && !wantBlocked) continue;
      if (a.status === "done" && !wantDone) continue;
      events.push(makeEvent(a, before.status, a.status, now));
    }
  }
  return { events, next };
}

function eventLines(ev) {
  const lines = [];
  lines.push(`Space: ${ev.agent.space_name || "?"}`);
  lines.push(`Tab: ${ev.agent.tab_name || "?"}`);
  const title = String(ev.agent.title ?? "").trim();
  if (title) {
    // Herdr composes agent titles as "<state icon> <task> · <model> · <folder>".
    // Each part gets its own line under a bare "Terminal" header; the leading
    // state icon is dropped because the alert header already shows the status.
    const stripIcon = (s) => s.replace(/^(?:[\p{Extended_Pictographic}\u2713\u2714]+[\ufe0f\u200d]*\s*)/u, "").trim();
    const parts = title.split(/\s*·\s*/).map((p) => stripIcon(p.trim())).filter(Boolean);
    if (parts.length > 0) {
      lines.push("Terminal");
      for (const p of parts) lines.push(`· ${p}`);
    }
  }
  return lines;
}

/**
 * Slack incoming-webhook payload. Sent as Block Kit — one mrkdwn section per
 * line so breaks render reliably in every client — with a plain {text}
 * fallback for notifications and clients without block support.
 */
export function buildSlackPayload(ev) {
  const emoji = ev.to === "done" ? "✅" : "🔔";
  const name = ev.agent.app || "agent";
  const lines = [`${emoji} *Herdr agent — ${statusLabel(ev.to)}* (${name})`, ...eventLines(ev)];
  return {
    text: lines.join("\n"),
    blocks: lines.map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })),
  };
}

/** Discord webhook payload (embed). */
export function buildDiscordPayload(ev) {
  const emoji = ev.to === "done" ? "✅" : "🔔";
  const name = ev.agent.app || "agent";
  const color = ev.to === "done" ? 0x57f287 : 0xfeb039;
  return {
    embeds: [{
      title: `${emoji} Herdr agent — ${statusLabel(ev.to)} (${name})`,
      description: eventLines(ev).join("\n"),
      color,
    }],
  };
}

const TG_TEXT_MAX = 4096; // Bot API hard cap per message.

function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Telegram Bot API sendMessage payload. HTML parse mode (only &, < and > need
 * escaping), capped at the 4096-character message limit. `chatId` passes through
 * as a string — Telegram accepts ids or @channel usernames, and strings avoid
 * int-precision loss on huge group ids.
 */
export function buildTelegramPayload(ev, chatId) {
  const emoji = ev.to === "done" ? "✅" : "🔔";
  const name = ev.agent.app || "agent";
  const head = `${emoji} <b>Herdr agent — ${escapeHtml(statusLabel(ev.to))}</b> (${escapeHtml(name)})`;
  let text = [head, ...eventLines(ev).map(escapeHtml)].join("\n");
  if (text.length > TG_TEXT_MAX) text = `${text.slice(0, TG_TEXT_MAX - 1)}…`;
  return { chat_id: String(chatId ?? "").trim(), parse_mode: "HTML", text };
}

/** Test-message payloads for the "Test" button. */
export function buildTestPayload(type, chatId) {
  if (type === "discord") {
    return {
      embeds: [{
        title: "✅ Herdr Agent Alert — test",
        description: "Channel connection confirmed.",
        color: 0x57f287,
      }],
    };
  }
  if (type === "telegram") {
    return {
      chat_id: String(chatId ?? "").trim(),
      text: "✅ Herdr Agent Alert — test — Channel connection confirmed.",
    };
  }
  return { text: "✅ *Herdr Agent Alert — test* — Channel connection confirmed." };
}

export function payloadFor(type, ev, chatId) {
  if (type === "discord") return buildDiscordPayload(ev);
  if (type === "telegram") return buildTelegramPayload(ev, chatId);
  return buildSlackPayload(ev);
}

/** Per-request webhook timeout. A hung endpoint must not stall the alert loop. */
export const POST_TIMEOUT_MS = 10_000;

/** POST JSON via an injected fetch implementation (so tests can use Node's).
 *  Bounded by an abort signal (~10 s) so one unreachable endpoint cannot hang
 *  the caller's whole send loop; runtimes without AbortSignal.timeout simply
 *  send unbounded (same behaviour as before). */
export async function postJson(fetchImpl, url, payload) {
  let signal;
  try {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      signal = AbortSignal.timeout(POST_TIMEOUT_MS);
    }
  } catch { /* no abort support — fall through unbounded */ }
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
  let text = "";
  try { text = await res.text(); } catch { /* empty body is fine */ }
  return { ok: Boolean(res.ok), status: res.status, text };
}

// ------------------------------------------------------------ retry queue
// Failed webhook deliveries are kept in the shared store under agent-notify.retries
// and re-sent on following watcher polls. Absent/corrupt key = empty queue, so no
// migration is needed when this lands.

/** Max delivery attempts per queued event (the first failed send counts as 1). */
export const RETRY_MAX_TRIES = 3;
/** Hard cap on queued items; oldest are evicted first. */
export const RETRY_MAX_ITEMS = 12;

/** Validate one queue item coming from the (untrusted) shared store. */
function sanitizeRetryItem(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const ev = v.ev;
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return null;
  const chIds = Array.isArray(v.chIds) ? v.chIds.filter((id) => typeof id === "string") : [];
  if (chIds.length === 0) return null;
  const tries = Number.isFinite(v.tries) && v.tries >= 1 ? Math.floor(v.tries) : 1;
  return { ev, chIds: [...new Set(chIds)], tries };
}

/** Shared-store value -> bounded list of valid retry items ([] when absent/corrupt). */
export function sanitizeRetries(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    const clean = sanitizeRetryItem(item);
    if (clean) out.push(clean);
  }
  // Newest last; keep at most RETRY_MAX_ITEMS (evict oldest on overflow).
  return out.slice(-RETRY_MAX_ITEMS);
}

/** Collapse duplicate failure messages for the toast body: "msg" / "msg ×3". */
export function summarizeFailures(messages) {
  const counts = new Map();
  for (const m of messages ?? []) counts.set(m, (counts.get(m) ?? 0) + 1);
  return [...counts.entries()].map(([m, n]) => (n > 1 ? `${m} ×${n}` : m)).join(", ");
}
