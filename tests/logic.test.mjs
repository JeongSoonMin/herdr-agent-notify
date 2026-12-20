// Pure-logic tests for agent-notify: webhook detection/masking, transition
// diffing, payload shapes and the retry-queue helpers.
// Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeRetries, summarizeFailures, RETRY_MAX_TRIES, RETRY_MAX_ITEMS, POST_TIMEOUT_MS,
  detectType, maskUrl, agentKey, formatElapsed, statusLabel, diffTransitions,
  buildSlackPayload, buildDiscordPayload, buildTelegramPayload, buildTestPayload, payloadFor, postJson,
} from "../mods/agent-notify/logic.js";

const ev = { agent: { app: "hermes" }, to: "blocked", pane: "p1", address: "a1" };

test("absent/corrupt queue values sanitize to []", () => {
  assert.deepEqual(sanitizeRetries(undefined), []);
  assert.deepEqual(sanitizeRetries(null), []);
  assert.deepEqual(sanitizeRetries({}), []);
  assert.deepEqual(sanitizeRetries("nope"), []);
});

test("valid items survive; junk entries are dropped", () => {
  const out = sanitizeRetries([
    { ev, chIds: ["c1"], tries: 1 },
    null,
    { ev: "bad", chIds: ["c1"] },          // ev must be an object
    { ev, chIds: [] },                     // no channels -> undeliverable
    { ev, chIds: "c1" },                   // chIds must be an array
    42,
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], { ev, chIds: ["c1"], tries: 1 });
});

test("non-string channel ids are filtered; duplicate ids collapse", () => {
  const out = sanitizeRetries([{ ev, chIds: ["c1", 7, "c1", null, "c2"], tries: 2 }]);
  assert.deepEqual(out[0].chIds, ["c1", "c2"]);
});

test("tries defaults to 1 for missing/invalid values", () => {
  const out = sanitizeRetries([
    { ev, chIds: ["c1"] },
    { ev, chIds: ["c1"], tries: 0 },
    { ev, chIds: ["c1"], tries: "x" },
    { ev, chIds: ["c1"], tries: 2.7 },
  ]);
  assert.deepEqual(out.map((i) => i.tries), [1, 1, 1, 2]);
});

test("queue is capped at RETRY_MAX_ITEMS keeping the newest", () => {
  const many = Array.from({ length: RETRY_MAX_ITEMS + 5 }, (_, i) => ({ ev: { ...ev, n: i }, chIds: ["c1"], tries: 1 }));
  const out = sanitizeRetries(many);
  assert.equal(out.length, RETRY_MAX_ITEMS);
  assert.equal(out[out.length - 1].ev.n, many.length - 1); // newest last
});

test("summarizeFailures collapses duplicates with ×N and keeps order", () => {
  assert.equal(summarizeFailures([]), "");
  assert.equal(summarizeFailures(undefined), "");
  assert.equal(
    summarizeFailures(["telegram: missing chat id", "slack HTTP 500", "telegram: missing chat id"]),
    "telegram: missing chat id ×2, slack HTTP 500",
  );
});

test("constants are sane", () => {
  assert.ok(RETRY_MAX_TRIES >= 2);
  assert.ok(RETRY_MAX_ITEMS >= RETRY_MAX_TRIES);
  assert.equal(POST_TIMEOUT_MS, 10_000);
});

// ------------------------------------------------------------ detectType

test("detectType accepts the three webhook hosts, https only", () => {
  assert.equal(detectType("https://hooks.slack.com/services/T00000/B00000/XXXX"), "slack");
  assert.equal(detectType("https://discord.com/api/webhooks/123/abc"), "discord");
  assert.equal(detectType("https://discordapp.com/api/webhooks/123/abc"), "discord");
  assert.equal(detectType("https://ptb.discord.com/api/webhooks/123/abc"), "discord");
  assert.equal(detectType("https://api.telegram.org/bot123:abc/sendMessage"), "telegram");
  assert.equal(detectType("https://DISCORD.COM/api/webhooks/1/x"), "discord"); // host case-insensitive
});

test("detectType rejects non-webhook URLs, http and junk", () => {
  assert.equal(detectType("http://hooks.slack.com/services/x"), null); // https only
  assert.equal(detectType("https://example.com/webhook"), null);
  assert.equal(detectType("https://discord.com/not-a-webhook/123"), null); // path prefix required
  assert.equal(detectType("https://api.telegram.org/botX/wrongpath"), "telegram"); // documented: token in path, no path check
  assert.equal(detectType("not a url"), null);
  assert.equal(detectType(""), null);
  assert.equal(detectType(null), null);
  assert.equal(detectType(undefined), null);
});

// -------------------------------------------------------------- maskUrl

test("maskUrl hides tokens and shows host + tail", () => {
  const slack = maskUrl("https://hooks.slack.com/services/T00/B00/0afCFQsecret");
  assert.equal(slack, "hooks.slack.com…secret"); // host + last 6 chars of the tail
  assert.equal(slack.includes("0afCFQ"), false); // full token never shown
  const discord = maskUrl("https://discord.com/api/webhooks/123456/abcdef123456");
  assert.equal(discord, "discord.com…123456");
  assert.equal(discord.includes("abcdef"), false);
  // Short tails show in full (prefixed with …).
  assert.equal(maskUrl("https://hooks.slack.com/services/abc"), "hooks.slack.com…abc");
});

test("maskUrl never surfaces a Telegram bot token", () => {
  const m = maskUrl("https://api.telegram.org/bot123456:AAHsecrettoken/sendMessage");
  assert.equal(m, "api.telegram.org/bot…oken");
  assert.equal(m.includes("AAHsecrettoken"), false);
  assert.equal(m.includes("123456:"), false);
  // Malformed telegram path still hides everything sensitive.
  assert.equal(maskUrl("https://api.telegram.org/nothing"), "api.telegram.org");
});

test("maskUrl falls back gracefully on junk", () => {
  assert.equal(maskUrl(null), "");
  assert.equal(maskUrl(""), "");
  const long = "x".repeat(50);
  assert.equal(maskUrl(long), `${"x".repeat(37)}…`);
  assert.equal(maskUrl("short-junk"), "short-junk");
});

// ------------------------------------------------------ identity/labels

test("agentKey prefers pane, then address, then space/tab", () => {
  assert.equal(agentKey({ pane: "p9", address: "a1" }), "p9");
  assert.equal(agentKey({ address: "a1" }), "a1");
  assert.equal(agentKey({ space: "s1", tab: "t2" }), "s1/t2");
  assert.equal(agentKey(null), "?");
  assert.equal(agentKey(undefined), "?");
});

test("formatElapsed buckets and statusLabel maps", () => {
  const now = 1_000_000_000_000;
  assert.equal(formatElapsed(now - 30_000, now), "just now");
  assert.equal(formatElapsed(now - 5 * 60_000, now), "5m ago");
  assert.equal(formatElapsed(now - 90 * 60_000, now), "2h ago"); // 1.5h rounds to 2h
  assert.equal(formatElapsed(now - 50 * 3600_000, now), "2d ago");
  assert.equal(formatElapsed(null, now), "");
  assert.equal(formatElapsed(now, 0), "");
  assert.equal(statusLabel("blocked"), "Needs response");
  assert.equal(statusLabel("done"), "Task done");
  assert.equal(statusLabel("weird"), "weird");
  assert.equal(statusLabel(null), "?");
});

// ----------------------------------------------------- diffTransitions

function agent(over = {}) {
  return { pane: "p1", address: "t7", status: "working", since: null, app: "opencode", ...over };
}

test("diffTransitions baselines first sightings silently", () => {
  const { events, next } = diffTransitions({}, [agent({ status: "blocked", since: 1 })], { now: 10 * 60_000, catchupMs: 60_000 });
  assert.deepEqual(events, []); // since far outside catchup
  assert.equal(next.p1.status, "blocked");
});

test("diffTransitions catches up recent first sightings", () => {
  const now = 10 * 60_000;
  const { events } = diffTransitions({}, [agent({ status: "done", since: now - 30_000 })], { now, catchupMs: 60_000 });
  assert.equal(events.length, 1);
  assert.equal(events[0].to, "done");
  assert.equal(events[0].from, null);
});

test("diffTransitions fires only on transitions into blocked/done", () => {
  const prev = { p1: { status: "working", since: null, seq: 0 } };
  let r = diffTransitions(prev, [agent({ status: "working" })], { now: 1 });
  assert.deepEqual(r.events, []); // same state
  r = diffTransitions(prev, [agent({ status: "idle" })], { now: 1 });
  assert.deepEqual(r.events, []); // into idle: silent
  r = diffTransitions({ p1: { status: "working", since: null, seq: 0 } }, [agent({ status: "blocked" })], { now: 1 });
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].from, "working");
  r = diffTransitions({ p1: { status: "working", since: null, seq: 0 } }, [agent({ status: "done" })], { now: 1 });
  assert.equal(r.events.length, 1);
  // blocked → done is a transition into done.
  r = diffTransitions({ p1: { status: "blocked", since: null, seq: 0 } }, [agent({ status: "done" })], { now: 1 });
  assert.equal(r.events.length, 1);
});

test("diffTransitions honors the blocked/done prefs", () => {
  const prev = { p1: { status: "working", since: null, seq: 0 } };
  const r1 = diffTransitions(prev, [agent({ status: "blocked" })], { now: 1, blocked: false });
  assert.deepEqual(r1.events, []);
  const r2 = diffTransitions(prev, [agent({ status: "done" })], { now: 1, done: false });
  assert.deepEqual(r2.events, []);
  const r3 = diffTransitions(prev, [agent({ status: "blocked" })], { now: 1, blocked: true, done: false });
  assert.equal(r3.events.length, 1);
});

test("diffTransitions drops vanished agents and tolerates junk", () => {
  const prev = { p1: { status: "working", since: null, seq: 0 }, p2: { status: "working", since: null, seq: 0 } };
  const { next } = diffTransitions(prev, [agent({ status: "working" }), null], { now: 1 });
  assert.equal(next.p2, undefined); // vanished
  assert.deepEqual(diffTransitions(null, null, { now: 1 }), { events: [], next: {} });
});

// ----------------------------------------------------------- payloads

const fullEv = {
  key: "p1", pane: "p1", address: "t7", from: "working", to: "blocked", since: 1, now: 2,
  agent: { app: "opencode", title: "⏸ Fix login · sonnet · ~/repo", space_name: "repo", tab_name: "fix", status: "blocked" },
};

test("buildSlackPayload: mrkdwn sections, one per line, icon-stripped title parts", () => {
  const p = buildSlackPayload(fullEv);
  assert.equal(p.text.includes("🔔 *Herdr agent — Needs response* (opencode)"), true);
  const texts = p.blocks.map((b) => b.text.text);
  assert.ok(p.blocks.every((b) => b.type === "section"));
  assert.equal(texts[0], "🔔 *Herdr agent — Needs response* (opencode)");
  assert.ok(texts.includes("Space: repo"));
  assert.ok(texts.includes("Tab: fix"));
  assert.ok(texts.includes("Terminal"));
  assert.ok(texts.includes("· Fix login")); // state icon stripped
  assert.ok(texts.includes("· sonnet"));
  assert.ok(texts.includes("· ~/repo"));
  const done = buildSlackPayload({ ...fullEv, to: "done" });
  assert.equal(done.text.startsWith("✅"), true);
});

test("buildDiscordPayload: color-coded embed", () => {
  const p = buildDiscordPayload(fullEv);
  assert.equal(p.embeds.length, 1);
  assert.equal(p.embeds[0].color, 0xfeb039); // amber = blocked
  assert.equal(buildDiscordPayload({ ...fullEv, to: "done" }).embeds[0].color, 0x57f287); // green
  assert.equal(p.embeds[0].title.includes("Needs response"), true);
});

test("buildTelegramPayload: HTML-escaped, 4096 cap, chat_id as string", () => {
  const p = buildTelegramPayload(fullEv, 12345678901234);
  assert.equal(typeof p.chat_id, "string"); // no int precision loss
  assert.equal(p.parse_mode, "HTML");
  assert.equal(p.text.includes("<b>Herdr agent — Needs response</b>"), true);
  const evil = buildTelegramPayload({ ...fullEv, agent: { ...fullEv.agent, title: "<script>&\"quote\"" } }, "1");
  assert.equal(evil.text.includes("<script>"), false);
  assert.ok(evil.text.includes("&lt;script&gt;"));
  assert.ok(evil.text.includes("&amp;"));
  const long = buildTelegramPayload({ ...fullEv, agent: { ...fullEv.agent, title: "x".repeat(5000) } }, "1");
  assert.ok(long.text.length <= 4096);
  assert.ok(long.text.endsWith("…"));
});

test("buildTestPayload + payloadFor routing", () => {
  assert.equal(buildTestPayload("slack").text.includes("test"), true);
  assert.equal(buildTestPayload("discord").embeds.length, 1);
  assert.equal(buildTestPayload("telegram", "42").chat_id, "42");
  assert.equal(payloadFor("discord", fullEv).embeds.length, 1);
  assert.equal(typeof payloadFor("telegram", fullEv, "9").text, "string");
  assert.equal(typeof payloadFor("slack", fullEv).text, "string"); // default route
});

// ------------------------------------------------------------ postJson

test("postJson returns {ok,status,text} and never throws on HTTP errors", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: false, status: 500, text: async () => "boom" };
  };
  const res = await postJson(fetchImpl, "https://hooks.slack.com/x", { text: "hi" });
  assert.equal(res.ok, false);
  assert.equal(res.status, 500);
  assert.equal(res.text, "boom");
  assert.equal(calls[0].opts.method, "POST");
  assert.equal(calls[0].opts.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].opts.body), { text: "hi" });
});

test("postJson survives an unreadable body", async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => { throw new Error("no body"); } });
  const res = await postJson(fetchImpl, "https://x", {});
  assert.equal(res.ok, true);
  assert.equal(res.text, "");
});