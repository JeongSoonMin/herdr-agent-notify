// Pure logic for the agent-alerts mod: no "herdr" imports, so it can be
// unit-tested under plain Node. Side-effecting code lives in main.js.

export const STATUS_LABEL = {
  blocked: "응답 필요",
  done: "작업 완료",
  working: "작업 중",
  idle: "대기",
};

export function statusLabel(status) {
  return STATUS_LABEL[status] ?? status ?? "?";
}

/** Slack vs Discord webhook detection from the URL. Returns "slack" | "discord" | null. */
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
  return null;
}

/** Display-safe form of a webhook URL: origin + last few chars of the secret token. */
export function maskUrl(url) {
  if (typeof url !== "string") return "";
  try {
    const u = new URL(url.trim());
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
  if (s < 60) return "방금";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}분 전`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}시간 전`;
  return `${Math.round(h / 24)}일 전`;
}

function makeEvent(a, from, to, now) {
  return {
    key: agentKey(a),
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
  lines.push(`스페이스: ${ev.agent.space_name || "?"} · 탭: ${ev.agent.tab_name || "?"}`);
  if (ev.agent.title) lines.push(`터미널: ${ev.agent.title}`);
  if (ev.since) {
    const el = formatElapsed(ev.since, ev.now);
    if (el) lines.push(`상태 변경: ${el}`);
  }
  return lines;
}

/** Slack incoming-webhook payload (mrkdwn). */
export function buildSlackPayload(ev) {
  const emoji = ev.to === "done" ? "✅" : "🔔";
  const name = ev.agent.app || "agent";
  const text = [
    `${emoji} *Herdr 에이전트 — ${statusLabel(ev.to)}* (${name})`,
    ...eventLines(ev),
  ].join("\n");
  return { text };
}

/** Discord webhook payload (embed). */
export function buildDiscordPayload(ev) {
  const emoji = ev.to === "done" ? "✅" : "🔔";
  const name = ev.agent.app || "agent";
  const color = ev.to === "done" ? 0x57f287 : 0xfeb039;
  return {
    embeds: [{
      title: `${emoji} Herdr 에이전트 — ${statusLabel(ev.to)} (${name})`,
      description: eventLines(ev).join("\n"),
      color,
    }],
  };
}

/** Test-message payloads for the "테스트" button. */
export function buildTestPayload(type) {
  if (type === "discord") {
    return {
      embeds: [{
        title: "✅ Herdr 에이전트 알림 테스트",
        description: "채널 연결이 확인되었습니다.",
        color: 0x57f287,
      }],
    };
  }
  return { text: "✅ *Herdr 에이전트 알림 테스트* — 채널 연결이 확인되었습니다." };
}

export function payloadFor(type, ev) {
  return type === "discord" ? buildDiscordPayload(ev) : buildSlackPayload(ev);
}

/** POST JSON via an injected fetch implementation (so tests can use Node's). */
export async function postJson(fetchImpl, url, payload) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  let text = "";
  try { text = await res.text(); } catch { /* empty body is fine */ }
  return { ok: Boolean(res.ok), status: res.status, text };
}