// Pure-logic tests for the retry queue + failure summarization helpers.
// Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeRetries, summarizeFailures, RETRY_MAX_TRIES, RETRY_MAX_ITEMS, POST_TIMEOUT_MS,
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