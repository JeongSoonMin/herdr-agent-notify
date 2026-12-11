import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { agents, checking, closeOverlay, notify, openOverlay, props, setShared, shared, theme } from "herdr";
import {
  detectType, maskUrl, diffTransitions, payloadFor, buildTestPayload, postJson, statusLabel, formatElapsed,
} from "./logic.js";

const CHANNELS_KEY = "***";
const PREFS_KEY = "***";
const LAST_KEY = "***";
const POLL_MS = 5000;
const CATCHUP_MS = 15 * 60 * 1000;

function getChannels() {
  const v = shared(CHANNELS_KEY);
  return Array.isArray(v) ? v.filter((c) => c && typeof c.url === "string") : [];
}

function getPrefs() {
  const v = shared(PREFS_KEY);
  return { blocked: true, done: true, toast: false, ...(v && typeof v === "object" ? v : {}) };
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export default class AgentAlerts extends View {
  init(_props, cx) {
    this.p = props() ?? {};
    this.isOverlay = Boolean(this.p.overlay);
    this.testState = {}; // channel id -> { ok, msg } (in-memory, dialog copy only)
    this.addError = "";
    if (this.isOverlay) {
      this.urlInput = InputState.new({
        value: "",
        placeholder: "https://hooks.slack.com/services/…  또는  https://discord.com/api/webhooks/…",
      });
      this.urlText = "";
      this.urlInput.on("change", (_e, cx) => {
        this.urlText = this.urlInput.value();
        this.addError = "";
        cx.notify();
      });
      this.urlInput.on("submit", () => this.addChannel());
      this.handle = cx.focus_handle();
      if (!checking()) {
        this.urlInput.focus();
        cx.timer.after(200, () => this.urlInput?.focus());
      }
    } else if (!checking()) {
      // The watcher lives only in the layout-mounted copy; overlay copies and
      // `herdr-app check` must not spawn it (no duplicate sends, no stranded tasks).
      this.startWatcher(cx);
    }
  }

  close() {
    if (this.urlInput) {
      this.urlInput.release();
      this.urlInput = null;
    }
  }

  // ---------------------------------------------------------------- watcher

  startWatcher(cx) {
    let prev = {};
    cx.spawn(async (cx) => {
      for (;;) {
        await cx.sleep(POLL_MS);
        try {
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
          if (events.length === 0) continue;

          const last = events[events.length - 1];
          setShared(LAST_KEY, { ts: Date.now(), label: `${statusLabel(last.to)} · ${last.agent.app || "agent"}` });

          if (channels.length > 0) {
            const failures = [];
            for (const ev of events) {
              for (const ch of channels) {
                try {
                  const res = await postJson(fetch, ch.url, payloadFor(ch.type, ev));
                  if (!res.ok) failures.push(`${ch.type} HTTP ${res.status}`);
                } catch (e) {
                  failures.push(`${ch.type} ${String(e?.message ?? e).slice(0, 60)}`);
                }
              }
            }
            if (failures.length > 0 && prefs.toast !== false) {
              notify({ title: "알림 전송 실패", body: failures.join(", "), level: "error", timeout: 8000 });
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
    openOverlay({ mod: "agent-alerts", kind: "dialog", width: 480, height: 560 });
  }

  addChannel() {
    const url = (this.urlText ?? "").trim();
    if (!url) return;
    const type = detectType(url);
    if (!type) {
      this.addError = "https:// 의 Slack 또는 Discord 웹훅 URL이 아닙니다.";
      return;
    }
    const channels = getChannels();
    if (channels.some((c) => c.url === url)) {
      this.addError = "이미 등록된 URL입니다.";
      return;
    }
    channels.push({ id: newId(), type, url, enabled: true });
    setShared(CHANNELS_KEY, channels);
    this.urlInput?.set_value("");
    this.urlText = "";
    this.addError = "";
  }

  removeChannel(id) {
    setShared(CHANNELS_KEY, getChannels().filter((c) => c.id !== id));
    delete this.testState[id];
  }

  toggleChannel(id) {
    const channels = getChannels().map((c) => (c.id === id ? { ...c, enabled: c.enabled === false } : c));
    setShared(CHANNELS_KEY, channels);
  }

  // Runs inside cx.spawn so the AsyncContext stays valid across the fetch.
  async testChannel(id, acx) {
    const ch = getChannels().find((c) => c.id === id);
    if (!ch) return;
    this.testState[id] = { ok: null, msg: "전송 중…" };
    try {
      const res = await postJson(fetch, ch.url, buildTestPayload(ch.type));
      this.testState[id] = res.ok
        ? { ok: true, msg: `성공 (HTTP ${res.status})` }
        : { ok: false, msg: `실패 (HTTP ${res.status})${res.text ? ` — ${res.text.slice(0, 60)}` : ""}` };
    } catch (e) {
      this.testState[id] = { ok: false, msg: `실패: ${String(e?.message ?? e).slice(0, 60)}` };
    }
    try { acx.notify(); } catch { /* view gone */ }
  }

  startTest(id, cx) {
    // The click's sync cx is only valid for this frame; hand the work to a task.
    cx.spawn(async (acx) => { await this.testChannel(id, acx); });
  }

  setPref(key, value) {
    setShared(PREFS_KEY, { ...getPrefs(), [key]: value });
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
          .child(on ? "켜짐" : "꺼짐"),
      );
  }

  renderChip(t) {
    const channels = getChannels();
    const enabled = channels.filter((c) => c.enabled !== false).length;
    const last = shared(LAST_KEY);
    const sub = enabled > 0
      ? `채널 ${enabled}개 · 감시 중`
      : "채널 없음 — 눌러서 등록";
    return h_flex()
      .id("agent-alerts-chip")
      .size_full()
      .items_center()
      .gap(7)
      .px(12)
      .cursor_pointer()
      .hover((s) => s.opacity(0.85))
      .on_click(() => this.openSettings())
      .tooltip("에이전트 알림: 응답 필요/완료 시 Slack·Disc로 전송")
      .child(div().text_size(12).child("🔔"))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(11.5).font_medium().child("에이전트 알림"))
        .child(div().text_size(10).text_color(t.dim).truncate().child(sub)))
      .when(Boolean(last?.label), (el) => el.child(
        div().text_size(9.5).text_color(t.dim)
          .child(`${last.label} · ${formatElapsed(last.ts, Date.now())}`),
      ));
  }

  renderSettings(t) {
    const p = props() ?? {};
    const prefs = getPrefs();
    const channels = getChannels();
    const detected = detectType(this.urlText ?? "");
    const self = this;

    const channelRow = (ch) => {
      const ts = this.testState[ch.id];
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
            .child(ch.type === "slack" ? "Slack" : "Discord"))
          .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child(maskUrl(ch.url)))
          .child(this.button(t, `aa-toggle-${ch.id}`, ch.enabled === false ? "꺼짐" : "켜짐", ch.enabled !== false, () => self.toggleChannel(ch.id), true))
          .child(this.button(t, `aa-test-${ch.id}`, "테스트", false, (_e, cx) => self.startTest(ch.id, cx), true))
          .child(this.button(t, `aa-del-${ch.id}`, "삭제", false, () => self.removeChannel(ch.id), true)))
        .when(Boolean(ts?.msg), (el) => el.child(
          div().text_size(10).text_color(ts.ok === true ? t.done : ts.ok === false ? t.blocked : t.dim)
            .child(ts.msg),
        ));
    };

    return v_flex()
      .id("agent-alerts-settings")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (p.overlay) closeOverlay(p.overlay);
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
        .child(div().flex_1().text_size(14.5).font_semibold().child("에이전트 알림"))
        .child(this.button(t, "aa-close", "닫기", false, () => { if (p.overlay) closeOverlay(p.overlay); }, true)))
      .child(div().pt(4).pb(8).text_size(10.5).text_color(t.dim)
        .child("에이전트가 응답이 필요하거나 작업을 마치면 지정한 채널로 보냅니다. Herdr 앱이 실행 중인 동안 감시합니다."))
      // prefs
      .child(div().pb(4).text_size(11.5).font_medium().text_color(t.dim).child("알림 설정"))
      .child(this.toggleRow(t, "응답 필요(blocked) 시 알림", prefs.blocked !== false, () => this.setPref("blocked", prefs.blocked === false)))
      .child(this.toggleRow(t, "작업 완료(done) 시 알림", prefs.done !== false, () => this.setPref("done", prefs.done === false)))
      .child(this.toggleRow(t, "전송 실패 시 앱 토스트도 표시", prefs.toast === true, () => this.setPref("toast", prefs.toast !== true)))
      // channels
      .child(div().pt(10).pb(4).text_size(11.5).font_medium().text_color(t.dim)
        .child(`등록된 채널 (${channels.length})`))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .when(channels.length === 0, (el) => el.child(
          div().py(8).text_size(11.5).text_color(t.dim)
            .child("아직 채널이 없습니다. 아래에 웹훅 URL을 붙여넣어 등록하세요."),
        ))
        .children(channels.map(channelRow)))
      // add form
      .child(div().pt(10).pb(4).text_size(11.5).font_medium().text_color(t.dim).child("채널 추가"))
      .child(Input.new(this.urlInput)
        .h(34).px(10).rounded(9).border_1()
        .border_color(this.addError ? t.blocked : t.input)
        .bg(t.background)
        .text_size(12))
      .child(div().pt(5).text_size(10.5)
        .text_color(this.addError ? t.blocked : t.dim)
        .child(this.addError || (detected ? `감지됨: ${detected === "slack" ? "Slack" : "Discord"} 웹훅` : "URL의 호스트로 Slack/Discord 여부를 자동 감지합니다.")))
      .child(h_flex().pt(10).justify_end()
        .child(this.button(t, "aa-add", "추가", true, () => this.addChannel())));
  }

  render() {
    const t = theme();
    if (this.isOverlay) return this.renderSettings(t);
    return this.renderChip(t);
  }
}