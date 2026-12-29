import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { officialRelay } from "../src/relay.ts";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<html lang="zh-CN"></html>', { url: "https://example.test" });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, location: dom.window.location });
const { NyxAssistantElement } = await import("../src/widget.ts");
dom.window.customElements.define("nyx-assistant", NyxAssistantElement);

function mockMicrophone(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: async () => ({ getTracks: () => [] }),
  } });
  t.after(() => original ? Object.defineProperty(navigator, "mediaDevices", original) : Reflect.deleteProperty(navigator, "mediaDevices"));
}

test("the standalone entry forwards per-script names and preserves localized defaults", async () => {
  const bundle = readFileSync(new URL("../browser/nyx-widget.js", import.meta.url), "utf8");
  for (const [lang, name, expected] of [
    ["zh", "", "Nyx 助手"], ["en", "   ", "Nyx Assistant"], ["zh", "Atlas-Ω", "Atlas-Ω"],
  ]) {
    const { window } = new JSDOM("", { url: "https://example.test", runScripts: "dangerously" });
    Object.assign(window, { TextEncoder, TextDecoder, fetch: () => assert.fail("Unexpected network request") });
    const script = window.document.createElement("script");
    script.dataset.proxy = "/";
    script.lang = lang;
    if (name) script.dataset.assistantName = name;
    script.dataset.voiceName = "Atlas Omega";
    script.textContent = bundle;
    try {
      window.document.body.append(script);
      await new Promise(resolve => window.addEventListener("DOMContentLoaded", resolve, { once: true }));
      const widget = window.document.querySelector("nyx-assistant")!;
      const launch = widget.shadowRoot!.querySelector("button.launch")!;
      assert.equal(launch.textContent, expected);
      assert.equal(launch.getAttribute("aria-label"), name.trim() ? "Atlas Omega" : null);
    } finally {
      window.close();
    }
  }
});

test("names stay local, remain plain text, and revert without a new connection", async t => {
  const a = new NyxAssistantElement(), b = new NyxAssistantElement();
  a.dataset.proxy = b.dataset.proxy = "/";
  b.dataset.assistantName = " Atlas-Ω ";
  b.dataset.voiceName = " Atlas Omega ";
  document.body.append(a, b);
  t.after(() => { a.remove(); b.remove(); });
  const host = b.host;
  const root = b.shadowRoot!;
  const launch = root.querySelector<HTMLButtonElement>(".launch")!;
  const panel = root.querySelector<HTMLElement>(".panel")!;
  const title = root.getElementById(panel.getAttribute("aria-labelledby")!)!;
  const input = root.querySelector("textarea")!;
  launch.click();
  input.value = "draft";
  assert.equal(launch.textContent, "Atlas-Ω");
  assert.equal(launch.getAttribute("aria-label"), "Atlas Omega");
  assert.equal(title.textContent, "Atlas-Ω");
  assert.equal(title.getAttribute("aria-label"), "Atlas Omega");
  assert.equal(input.placeholder, "给 Atlas-Ω 发消息…");
  assert.equal(input.getAttribute("aria-label"), "给 Atlas Omega 发消息");
  assert.equal(a.shadowRoot!.querySelector(".launch")!.textContent, "Nyx 助手");
  a.lang = b.lang = "en";
  assert.equal(a.shadowRoot!.querySelector(".launch")!.textContent, "Nyx Assistant");
  assert.equal(new NyxAssistantElement().shadowRoot!.querySelector(".launch")!.textContent, "Nyx 助手");
  assert.equal(input.placeholder, "Message Atlas-Ω…");
  root.querySelector<HTMLButtonElement>(".close")!.click();
  launch.click();
  assert.equal(title.textContent, "Atlas-Ω");
  const literal = '<img src="unknown"> $& {value} ' + "Ω".repeat(300);
  b.assistantName = literal;
  b.voiceName = " ";
  assert.equal(title.textContent, literal);
  assert.equal(title.querySelector("img"), null);
  assert.equal(input.placeholder, "Message " + literal + "…");
  assert.equal(input.getAttribute("aria-label"), "Message " + literal);
  root.querySelector<HTMLButtonElement>(".close")!.click();
  assert.equal(panel.hidden, true);
  assert.equal(root.activeElement, launch);
  b.assistantName = "  ";
  assert.equal(title.textContent, "Nyx Assistant");
  assert.equal(launch.hasAttribute("aria-label"), false);
  assert.equal(title.hasAttribute("aria-label"), false);
  assert.equal(input.getAttribute("aria-label"), "Message");
  assert.equal(input.placeholder, "Message Nyx…");
  assert.equal(input.value, "draft");
  assert.equal(b.host, host);
});

test("changing widget language preserves its inputs and localizes a pending authorization failure", async () => {
  const widget = document.createElement("nyx-assistant");
  widget.dataset.nyxid = "https://example.test";
  document.body.append(widget);
  const view = widget.shadowRoot!;
  const input = view.querySelector("textarea")!;
  input.value = "keep my draft";
  assert.equal(view.querySelector(".connect")!.textContent, "仅文字聊天");
  widget.lang = "en-US";
  assert.equal(view.querySelector(".connect")!.textContent, "Text only");
  assert.equal(input.getAttribute("aria-label"), "Message");
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(null, { status: 403 });
    view.querySelector<HTMLButtonElement>(".connect")!.click();
    await new Promise<void>((resolve) => {
      const observer = new dom.window.MutationObserver(() => {
        if (view.querySelector(".status")!.textContent.includes("403")) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(view.querySelector(".status")!, { childList: true });
    });
    assert.match(view.querySelector(".status")!.textContent, /authorization request failed \(HTTP 403\)/);
    widget.lang = "zh-CN";
    assert.match(view.querySelector(".status")!.textContent, /授权请求失败（HTTP 403）/);
    assert.equal(input.value, "keep my draft");
  } finally {
    globalThis.fetch = original;
    widget.remove();
  }
});

test("a widget inherits page language and keeps the connected host when language changes", async () => {
  document.documentElement.lang = "en-GB";
  const widget = new NyxAssistantElement();
  widget.dataset.proxy = "/";
  document.body.append(widget);
  try {
    const view = widget.shadowRoot!;
    const input = view.querySelector("textarea")!;
    const host = widget.host;
    input.value = "draft";
    assert.equal(input.placeholder, "Message Nyx…");
    document.documentElement.lang = "zh-Hans";
    await Promise.resolve();
    assert.equal(input.placeholder, "给 Nyx 发消息…");
    widget.lang = "en-AU";
    assert.equal(input.placeholder, "Message Nyx…");
    assert.equal(input.value, "draft");
    assert.equal(widget.host, host);
    widget.removeAttribute("lang");
    assert.equal(input.placeholder, "给 Nyx 发消息…");
  } finally {
    widget.remove();
    document.documentElement.lang = "zh-CN";
  }
});

test("browser language preferences are tried in order with Chinese as the final fallback", () => {
  document.documentElement.removeAttribute("lang");
  const navigator = dom.window.navigator;
  const widget = new NyxAssistantElement();
  widget.dataset.proxy = "/";
  try {
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["fr-FR", "en-CA"] });
    document.body.append(widget);
    const title = widget.shadowRoot!.querySelector(".title-label")!;
    assert.equal(title.textContent, "Nyx Assistant");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["invalid tag", "fr-FR"] });
    window.dispatchEvent(new dom.window.Event("languagechange"));
    assert.equal(title.textContent, "Nyx 助手");
  } finally {
    widget.remove();
    Reflect.deleteProperty(navigator, "languages");
    document.documentElement.lang = "zh-CN";
  }
});

for (const [voiceEnabled, mode, openAI] of [
  [true, "text", "absent"], [true, "voice", "absent"], [true, "voice", "available"],
  [true, "voice", "missing-credential"], [true, "voice", "inactive"], [false, "text", "absent"],
] as const) {
  test(`widget offers voice according to the approved OpenAI connection (voice=${voiceEnabled}, mode=${mode}, OpenAI=${openAI})`, async t => {
    const widget = new NyxAssistantElement();
    widget.dataset.storage = "memory";
    if (!voiceEnabled) widget.dataset.keySource = "new";
    if (!voiceEnabled) widget.dataset.voice = "false";
    const services = ["chrono-llm-public", "llm-nyx"];
    const granted = openAI === "absent" ? services : [...services, "llm-openai"];
    let requests = 0;
    t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
      assert.equal(input.origin, officialRelay);
      if (input.pathname.endsWith("/request")) {
        requests++;
        assert.equal(JSON.parse(String(init.body)).requested_profile, "nyx-widget");
        return Response.json({ device_code: "device", user_code: "ABC-DEF",
          verification_uri: "https://nyxid.ai/login/agent-key", interval: 1, expires_in: 60 });
      }
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ credential: "test-child", credential_id: "first", api_key: {
        id: "widget-key", owner_id: "me", scopes: "proxy", allow_all_services: false, allow_all_nodes: false,
        allow_auto_connected_services: false, allowed_node_ids: [], allowed_service_ids: granted,
        effective_services: granted.map(slug => ({ id: slug, slug, is_active: slug !== "llm-openai" || openAI !== "inactive",
          credential_missing: slug === "llm-openai" && openAI === "missing-credential" })),
      } });
    });
    document.body.append(widget);
    try {
      assert.equal(widget.voiceEnabled, voiceEnabled);
      const view = widget.shadowRoot!;
      if (voiceEnabled) {
        widget.connect();
        assert.equal(requests, 0, "opening the choices does not start enrollment");
        assert.equal(view.querySelector<HTMLButtonElement>(".connect-voice")!.hidden, false);
      } else {
        assert.equal(view.querySelector<HTMLButtonElement>(".connect-voice")!.hidden, true);
      }
      view.querySelector<HTMLButtonElement>(mode === "voice" ? ".connect-voice" : ".connect")!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
      const guide = view.querySelector<HTMLElement>(".approval")!;
      assert.equal(guide.hidden, false);
      assert.equal(guide.querySelectorAll("ol > li").length, 3);
      widget.lang = "zh";
      assert.match(guide.textContent, /单独授权/);
      assert.match(guide.textContent, /ABC-DEF/);
      assert.match(guide.textContent, /切回本页/);
      widget.lang = "en";
      assert.match(guide.textContent, /separate permission/);
      assert.match(guide.textContent, /ABC-DEF/);
      assert.match(guide.textContent, /return to this tab/);
      const login = new URL(view.querySelector<HTMLAnchorElement>(".verify")!.href);
      assert.equal(login.origin, "https://nyxid.ai");
      assert.equal(login.searchParams.get("key_source"), "new");
      assert.equal(login.searchParams.get("permissions"), "proxy");
      assert.deepEqual(login.searchParams.get("services")!.split(",").sort(),
        mode === "voice" ? [...services, "llm-openai"] : services);
      await new Promise<void>(resolve => widget.addEventListener("nyx-ready", () => resolve(), { once: true }));
      assert.equal(guide.hidden, true);
      assert.equal(guide.querySelector("a")!.hasAttribute("href"), false);
      const phone = view.querySelector<HTMLButtonElement>(".voice-toggle")!;
      const canCall = voiceEnabled && openAI === "available";
      assert.equal(phone.hidden, !canCall);
      assert.equal(view.querySelector<HTMLElement>(".voice-preference")!.hidden, !canCall);
      assert.equal(view.querySelector("textarea")!.hidden, false);
      const input = view.querySelector("textarea")!;
      assert.equal(view.activeElement, input);
      const toggle = view.querySelector<HTMLButtonElement>(".settings-toggle")!;
      const settings = view.getElementById(toggle.getAttribute("aria-controls")!)!;
      assert.equal(settings.hidden, true);
      toggle.click();
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(settings.hidden, false);
      assert.ok(settings.querySelector<HTMLAnchorElement>(".access a")!.href);
      assert.equal(settings.querySelector<HTMLElement>(".disconnect")!.hidden, false);
      toggle.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(settings.hidden, true);
      assert.equal(view.activeElement, toggle);
      const send = view.querySelector<HTMLButtonElement>(".send")!;
      assert.equal(send.disabled, true);
      assert.equal(send.hidden, canCall);
      input.value = "   "; input.dispatchEvent(new Event("input"));
      assert.equal(send.disabled, true);
      input.value = "hello"; input.dispatchEvent(new Event("input"));
      assert.equal(phone.hidden, true);
      assert.equal(view.querySelector<HTMLButtonElement>(".send")!.hidden, false);
      assert.equal(send.disabled, false);
      assert.equal(requests, 1);
    } finally {
      widget.remove();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });
}

test("the default widget reuses its previous catalog voice grant for a temporary call", { timeout: 3500 }, async t => {
  const { TemporaryCall } = await import("../src/temporary-call.ts");
  mockMicrophone(t);
  const { promise: started, resolve: connected } = Promise.withResolvers<void>();
  const start = t.mock.method(TemporaryCall.prototype, "start", async () => connected());
  for (const [name, value] of [["Option", dom.window.Option], ["Audio", dom.window.Audio]] as const) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
  }
  t.mock.method(TemporaryCall.prototype, "end", async () => {});
  const requested = ["chrono-llm-public", "llm-nyx", "llm-openai"];
  const rows = [...requested, "nyxbot-voice"].map((slug, i) => ({
    id: "00000000-0000-4000-8000-00000000000" + i,
    slug, catalog_service_slug: slug, is_active: true,
  }));
  const identity = { credential_id: "child", api_key: {
    id: "old-widget-key", owner_id: "owner", scopes: "proxy",
    allow_all_services: false, allow_all_nodes: false, allow_auto_connected_services: false,
    allowed_node_ids: [], allowed_service_ids: rows.map(r => r.id), effective_services: rows,
  } };
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    paths.push((init.method ?? "GET") + " " + url.pathname);
    if (url.pathname.endsWith("/request")) return Response.json({ device_code: "device", user_code: "ABC-DEF",
      verification_uri: "https://nyxid.ai/login/agent-key", interval: 1, expires_in: 60 });
    if (url.pathname.endsWith("/poll")) return Response.json({ ...identity, credential: "child" });
    if (url.pathname.endsWith("/self")) return init.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json(identity);
    throw Error("Unexpected route: " + url.pathname);
  });
  const widget = new NyxAssistantElement();
  widget.dataset.storage = "memory";
  document.body.append(widget);
  const ready = new Promise<void>(resolve => widget.addEventListener("nyx-ready", () => resolve(), { once: true }));
  try {
    widget.connect("voice");
    await new Promise(resolve => setTimeout(resolve, 0));
    const view = widget.shadowRoot!;
    const link = new URL(view.querySelector<HTMLAnchorElement>(".verify")!.href);
    assert.deepEqual(link.searchParams.get("services")!.split(","), requested);
    await ready;
    assert.deepEqual(widget.access?.services, [...requested, "nyxbot-voice"].sort());
    view.querySelector<HTMLButtonElement>(".voice-toggle")!.click();
    await started;
    assert.equal(start.mock.callCount(), 1);
    assert.deepEqual(paths, ["POST /api/v1/auth/agent-key/request", "POST /api/v1/auth/agent-key/poll", "GET /api/v1/auth/agent-key/self"]);
  } finally {
    widget.remove();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
});

test("a catalog-only voice grant can refresh the same key and select a newly published Bot", async t => {
  mockMicrophone(t);
  const { WidgetVoice } = await import("../src/widget-voice.ts");
  const { NyxIDConnection } = await import("../src/connection.ts");
  t.mock.method(globalThis, "fetch", fetchResponse);
  const savedOption = Object.getOwnPropertyDescriptor(globalThis, "Option");
  Object.defineProperty(globalThis, "Option", { configurable: true, value: dom.window.Option });
  t.after(() => savedOption ? Object.defineProperty(globalThis, "Option", savedOption) : Reflect.deleteProperty(globalThis, "Option"));
  const generic = "035140d4-3b95-4515-a1b6-1eaef20cf266";
  const published = "adba29b6-9e56-4b88-a5ea-69fb4dc0eb60";
  const row = (id: string) => ({ id, slug: "nyxbot-voice", label: "NyxBot Voice", is_active: true });
  let identities = 0;
  async function fetchResponse(input: URL) {
    if (input.pathname.endsWith("/self")) {
      const ids = ++identities === 1 ? [generic] : [generic, published];
      return Response.json({ credential_id: "child", api_key: {
        id: "key", owner_id: "owner", scopes: "proxy", allow_all_services: false, allow_auto_connected_services: false,
        allow_all_nodes: false, allowed_node_ids: [], allowed_service_ids: ids, effective_services: ids.map(row),
      } });
    }
    if (input.pathname.includes(generic)) return Response.json({ error: "api_key_scope_forbidden",
      message: "API key scope forbidden: Voice connection is unavailable" }, { status: 403 });
    if (input.pathname.endsWith("/agents")) return Response.json({ agents: [
      { service_id: published, agent_id: published, name: "My Bot", conversation_id: "thread" },
    ] });
    return Response.json({ options: [] });
  }
  const root = document.createElement("div"), toggle = document.createElement("button");
  const voice = new WidgetVoice(root, toggle, document.createElement("div"), key => key, () => {});
  const owner = new NyxAssistantElement();
  owner.dataset.proxy = "/";
  document.body.append(owner);
  t.after(() => owner.remove());
  const keyUrl = "https://login.example/keys/api-key/key";
  voice.setConnection(NyxIDConnection.fromAgentKey("https://relay.example", "child"), keyUrl, "auto",
    { host: owner.host!, name: "Atlas Omega", displayName: "Atlas-Ω", instructions: () => "" });
  toggle.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(root.querySelector(".voice-status")!.textContent, "voiceNeedsBinding");
  const setup = root.querySelector<HTMLAnchorElement>(".voice-setup")!;
  assert.equal(setup.href, "https://login.example/assistant?details=grants");
  assert.equal(setup.hidden, false);
  assert.equal(root.querySelector<HTMLAnchorElement>(".voice-key")!.href, keyUrl);
  root.querySelector<HTMLButtonElement>(".voice-retry")!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(root.querySelector(".voice-name")!.textContent, "My Bot");
  assert.equal(root.querySelectorAll(".voice-bot option").length, 1);
  assert.equal(root.querySelector<HTMLElement>(".voice-repair")!.hidden, true);
  assert.equal(identities, 2);
  await voice.setConnection();
  assert.equal(setup.hidden, true);
  assert.equal(setup.hasAttribute("href"), false);
});

test("refresh restores only a verified scoped draft and panel, keeping voice idle", async t => {
  const { BrowserAuthorization } = await import("../src/widget-auth.ts");
  const { NyxIDConnection } = await import("../src/connection.ts");
  const { TemporaryCall } = await import("../src/temporary-call.ts");
  const voiceStart = t.mock.method(TemporaryCall.prototype, "start", async () => {});
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: dom.window.sessionStorage });
  t.after(() => { dom.window.sessionStorage.clear(); Reflect.deleteProperty(globalThis, "sessionStorage"); });
  const connection = NyxIDConnection.fromAgentKey("https://relay.test", "scoped-child");
  const request = t.mock.method(connection, "request", async () => Response.json({
    id: "first", conversation: { id: "thread" }, status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Nyx history" }] }],
  }));
  let child = "original";
  let gate = Promise.resolve();
  t.mock.method(BrowserAuthorization.prototype, "restore", async () => {
    await gate;
    return { connection, revoke: async () => {}, credentialId: child, access: { services: ["llm-nyx"], managementUrl: "https://id.test/keys" } };
  });
  const mount = (scope: string) => {
    const widget = new NyxAssistantElement();
    widget.dataset.session = scope;
    const ready = new Promise<void>(resolve => widget.addEventListener("nyx-ready", () => resolve(), { once: true }));
    document.body.append(widget);
    const view = widget.shadowRoot!;
    return { widget, ready, view, input: view.querySelector("textarea")!, panel: view.querySelector<HTMLElement>(".panel")! };
  };
  const first = mount("workspace");
  await first.ready;
  first.view.querySelector<HTMLButtonElement>(".launch")!.click();
  first.widget.assistantName = "Atlas-Ω";
  await first.widget.sendMessage("Who are you?");
  assert.equal(request.mock.calls[0].arguments[0], "llm-nyx");
  const body = JSON.parse(String(request.mock.calls[0].arguments[2]?.body));
  assert.equal(body.model, "nyxagent/chat");
  assert.match(body.instructions, /Atlas-Ω/);
  assert.equal(first.view.querySelector(".markdown")!.getAttribute("aria-label"), "Atlas-Ω");
  first.input.value = "my unsent text";
  first.input.dispatchEvent(new Event("input"));
  first.widget.remove();

  const verify = Promise.withResolvers<void>();
  gate = verify.promise;
  const restored = mount("workspace");
  restored.widget.assistantName = "Atlas-Ω";
  restored.widget.voiceName = "Atlas Omega";
  assert.equal(restored.input.value, "");
  assert.equal(restored.panel.hidden, true);
  verify.resolve();
  await restored.ready;
  assert.equal(restored.input.value, "my unsent text");
  assert.equal(restored.view.querySelector(".title-label")!.textContent, "Atlas-Ω");
  const answer = restored.view.querySelector(".markdown")!;
  assert.equal(answer.getAttribute("aria-label"), "Atlas Omega");
  assert.equal(answer.getAttribute("role"), "group");
  assert.equal(restored.view.querySelector(".user")!.getAttribute("aria-label"), "你");
  restored.widget.lang = "en";
  restored.widget.assistantName = "";
  assert.equal(restored.view.querySelector(".user")!.getAttribute("aria-label"), "You");
  assert.equal(answer.getAttribute("aria-label"), "Nyx");
  assert.equal(answer.textContent.trim(), "Nyx history");
  assert.equal(restored.panel.hidden, false);
  assert.equal(restored.view.querySelector(".launch")!.getAttribute("aria-expanded"), "true");
  assert.equal(restored.view.querySelector<HTMLElement>(".voice")!.hidden, true);
  assert.equal(voiceStart.mock.callCount(), 0);
  restored.view.querySelector<HTMLButtonElement>(".close")!.click();
  restored.widget.remove();

  for (const [scope, credentialId, expected] of [
    ["workspace", "original", "my unsent text"], ["other", "original", ""], ["workspace", "different", ""],
  ]) {
    child = credentialId!;
    const next = mount(scope!);
    await next.ready;
    assert.equal(next.input.value, expected);
    assert.equal(next.panel.hidden, true);
    next.widget.remove();
  }
});

test("the widget recovers from missing input, switches camera and composite video, and releases capture", { timeout: 4000 }, async t => {
  const { BrowserAuthorization } = await import("../src/widget-auth.ts");
  const { NyxIDConnection } = await import("../src/connection.ts");
  const connection = NyxIDConnection.fromAgentKey("https://relay.test", "child");
  const service = { id: "openai", slug: "llm-openai", label: "OpenAI", active: true };
  t.mock.method(BrowserAuthorization.prototype, "restore", async () => ({
    connection, identity: { services: [service], scopes: ["proxy"] }, credentialId: "child", access: { services: ["llm-nyx", "llm-openai"], managementUrl: "https://id.test/keys" },
  }));
  t.mock.method(connection, "getAgentIdentity", async () => ({ services: [service], scopes: ["proxy"] }));
  const requestCall = t.mock.method(connection, "requestService", async () => Response.json({
    session: {id: "live_1"}, transport: {type: "webrtc", sdp: "v=0\r\n"},
  }, {status: 201}));
  let failure = "NotFoundError";
  let pending: Promise<void> | undefined;
  const track = { stop: t.mock.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const cameraTrack = Object.assign(new EventTarget(), { kind: "video", readyState: "live", stop: t.mock.fn() });
  const capture = t.mock.fn(async (constraints: MediaStreamConstraints) => {
    if (constraints.video) {
      assert.equal(constraints.audio, false);
      return { getTracks: () => [cameraTrack], getVideoTracks: () => [cameraTrack] };
    }
    assert.ok(constraints.audio);
    assert.equal(typeof constraints.audio === "object" && "deviceId" in constraints.audio, false);
    if (failure) throw new DOMException("Capture failed", failure);
    await pending;
    return stream;
  });
  // jsdom allocates timers in its Window. Match the browser’s global timer namespace.
  t.mock.method(window, "setInterval", setInterval);
  t.mock.method(window, "setTimeout", setTimeout);
  const addTrack = t.mock.fn();
  const sender = { track: null as MediaStreamTrack | null,
    async replaceTrack(track: MediaStreamTrack | null) { this.track = track; } };
  class Peer {
    iceGatheringState = "complete";
    localDescription = { sdp: "v=0" };
    events = { readyState: "open", onopen: () => {}, onmessage: (_event: {data: string}) => {},
      send: (data: string) => {
        if (JSON.parse(data).type === "session.close") this.events.onmessage({data: '{"type":"session.closed"}'});
      } };
    addTrack = addTrack;
    addTransceiver() {
      return { currentDirection: "sendonly", sender };
    }
    createDataChannel() { return this.events; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() {}
    async setRemoteDescription() {
      this.events.onopen();
      this.events.onmessage({data: '{"type":"session.started","session":{"id":"live_1"}}'});
    }
    close() {}
  }
  for (const [object, key, value] of [
    [globalThis, "RTCPeerConnection", Peer], [globalThis, "Option", dom.window.Option],
    [globalThis, "MediaStream", class {
      tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[]) { this.tracks = tracks; }
      getVideoTracks() { return this.tracks; }
    }],
    [globalThis, "Audio", class { pause() {} }], [navigator, "mediaDevices", { getUserMedia: capture }],
  ] as const) {
    const original = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(object, key, original) : Reflect.deleteProperty(object, key));
  }
  const mount = async () => {
    const widget = new NyxAssistantElement();
    const ready = new Promise(resolve => widget.addEventListener("nyx-ready", resolve, { once: true }));
    document.body.append(widget);
    t.after(() => widget.remove());
    await ready;
    const view = widget.shadowRoot!;
    return { widget, view, preference: view.querySelector<HTMLInputElement>(".voice-preference input")!,
      phone: view.querySelector<HTMLButtonElement>(".voice-toggle")!, input: view.querySelector("textarea")! };
  };
  t.after(() => dom.window.localStorage.clear());
  const { widget, view, preference, phone, input } = await mount();
  widget.lang = "en";
  widget.assistantName = "Atlas-Ω";
  widget.voiceName = "Atlas Omega";
  const host = widget.host;
  view.querySelector<HTMLButtonElement>(".launch")!.click();
  assert.equal(capture.mock.callCount(), 0);
  phone.click();
  assert.equal(capture.mock.callCount(), 1, "dial requests the microphone inside the click handler");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(view.querySelector(".status")!.textContent, /no microphone/i);
  assert.equal(view.activeElement, input);
  assert.equal(view.querySelector("form")!.hidden, false);
  assert.equal(requestCall.mock.callCount(), 0);
  assert.equal(widget.host, host);
  widget.lang = "zh";
  assert.match(view.querySelector(".status")!.textContent, /未找到麦克风/);
  preference.click();
  assert.ok(phone.hidden);
  input.value = "keep my draft";
  input.dispatchEvent(new Event("input"));
  assert.equal(view.querySelector<HTMLButtonElement>(".send")!.hidden, false);
  assert.equal((await mount()).preference.checked, false);
  failure = "";
  preference.click();
  assert.equal(capture.mock.callCount(), 2, "enabling voice requests the microphone in the change handler");
  assert.ok(phone.disabled);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(track.stop.mock.callCount(), 1, "the permission check releases capture without dialing");
  assert.equal(phone.disabled, false);
  assert.equal(requestCall.mock.callCount(), 0);
  assert.equal(input.value, "keep my draft");
  input.value = "";
  input.dispatchEvent(new Event("input"));
  failure = "NotAllowedError";
  phone.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(view.querySelector(".status")!.textContent, /允许此站点使用麦克风/);
  assert.equal(requestCall.mock.callCount(), 0);

  failure = "";
  const permission = Promise.withResolvers<void>();
  pending = permission.promise;
  phone.click();
  preference.click();
  permission.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(track.stop.mock.callCount(), 2);
  assert.equal(requestCall.mock.callCount(), 0);
  pending = undefined;
  failure = "NotAllowedError";
  preference.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(view.querySelector(".status")!.textContent, /允许此站点使用麦克风/);
  assert.equal(input.hidden, false);
  assert.equal(phone.disabled, false);
  failure = "";
  phone.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(view.querySelector(".voice-status")!.textContent, "通话中");
  assert.equal(addTrack.mock.calls[0]?.arguments[0], track);
  assert.equal(requestCall.mock.callCount(), 1);
  assert.equal(view.querySelector(".voice-name")!.textContent, "Atlas-Ω");
  const offer = JSON.parse(String(requestCall.mock.calls[0].arguments[2]?.body));
  assert.match(offer.session.instructions, /Atlas Omega/);
  assert.equal(cameraTrack.stop.mock.callCount(), 0);
  const camera = () => view.querySelector<HTMLButtonElement>(".voice-camera")!;
  const preview = view.querySelector<HTMLVideoElement>(".voice-preview")!;
  assert.ok(preview?.hidden, "audio-only calls have no preview");
  const previewTrack = () => (preview.srcObject as MediaStream | null)?.getVideoTracks()[0];
  assert.equal(camera().hidden, false);
  assert.equal(camera().textContent, "共享摄像头");
  const video = widget.liveVideo!;
  const states: unknown[] = [];
  widget.addEventListener("nyx-state", () => states.push(widget.liveVideo?.source));
  camera().click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const stopCamera = camera();
  assert.equal(stopCamera.getAttribute("aria-pressed"), "true");
  assert.equal(stopCamera.textContent, "关闭摄像头");
  assert.equal(states.at(-1), "camera");
  assert.equal(preview.hidden, false);
  assert.ok(preview.muted && preview.playsInline && preview.autoplay);
  assert.equal(previewTrack(), cameraTrack);
  assert.equal(preview.classList.contains("mirrored"), true);
  const cameraStream = preview.srcObject;
  widget.lang = "en";
  assert.equal(preview.srcObject, cameraStream);
  assert.equal(camera(), stopCamera);
  assert.equal(stopCamera.textContent, "Turn off camera");
  stopCamera.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(cameraTrack.stop.mock.callCount(), 1);
  assert.ok(preview.hidden);
  assert.equal(preview.srcObject, null);
  assert.equal(camera().textContent, "Share camera");
  const borrowed = Object.assign(new EventTarget(), {kind: "video", readyState: "live", stop: t.mock.fn()});
  const share = camera();
  share.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
  await video.setTrack(borrowed as unknown as MediaStreamTrack);
  share.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
  share.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(video.hostTrack, borrowed, "a pending Share gesture cannot stop the new source");
  assert.equal(camera().textContent, "Stop sharing video");
  assert.equal(states.at(-1), "host");
  assert.equal(previewTrack(), borrowed);
  assert.equal(preview.classList.contains("mirrored"), false);
  camera().click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(video.hostTrack, null);
  assert.equal(borrowed.stop.mock.callCount(), 0);
  assert.equal(requestCall.mock.callCount(), 1);
  const beginCameraRequest = () => {
    const permission = Promise.withResolvers<void>();
    const late = Object.assign(new EventTarget(), {kind: "video", readyState: "live", stop: t.mock.fn()});
    capture.mock.mockImplementationOnce(async () => {
      await permission.promise;
      return { getTracks: () => [late], getVideoTracks: () => [late] };
    });
    camera().click();
    const cancel = camera();
    assert.equal(cancel.textContent, "Cancel camera");
    assert.ok(preview.hidden);
    return { permission, late, cancel, requests: capture.mock.callCount() };
  };
  for (const failure of ["rejected", "ended"]) {
    await t.test(`Cancel cannot start capture after a host swap fails (${failure})`, async t => {
      const { permission, late, cancel, requests } = beginCameraRequest();
      cancel.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
      const host = Object.assign(new EventTarget(), {kind: "video", readyState: "live", stop: t.mock.fn()});
      if (failure === "rejected") t.mock.method(sender, "replaceTrack", async () => { throw Error("swap failed"); });
      const swap = video.setTrack(host as unknown as MediaStreamTrack);
      if (failure === "ended") host.readyState = "ended";
      await assert.rejects(swap);
      assert.equal(camera().textContent, "Share camera");
      cancel.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
      cancel.click();
      permission.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(capture.mock.callCount(), requests, "Cancel must never request a second stream");
      assert.notEqual(camera(), cancel);
      assert.equal(camera().textContent, "Share camera");
      assert.equal(camera().getAttribute("aria-pressed"), "false");
      assert.equal(late.stop.mock.callCount(), 1);
      assert.equal(host.stop.mock.callCount(), 0);
      assert.equal(video.source, null);
      assert.equal(sender.track, null);
    });
  }
  await t.test("holding Enter on Cancel cannot activate Share when it gains focus", async () => {
    const { permission, late, cancel, requests } = beginCameraRequest();
    cancel.focus();
    const enter = (repeat: boolean) => new dom.window.KeyboardEvent("keydown", {
      key: "Enter", repeat, bubbles: true, cancelable: true,
    });
    if (cancel.dispatchEvent(enter(false))) cancel.click();
    const share = camera();
    assert.equal(share.textContent, "Share camera");
    share.focus();
    if (share.dispatchEvent(enter(true))) share.click();
    permission.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(capture.mock.callCount(), requests);
    assert.equal(late.stop.mock.callCount(), 1);
    assert.equal(sender.track, null);
  });
  for (const source of ["camera", "host"]) {
    await t.test(`Space pressed on Stop cannot start capture after ${source} video ends`, async () => {
      if (source === "camera") {
        camera().click();
        await new Promise(resolve => setTimeout(resolve, 0));
      } else await video.setTrack(borrowed as unknown as MediaStreamTrack);
      const stop = camera();
      assert.equal(video.source, source);
      stop.focus();
      assert.equal(view.activeElement, stop);
      stop.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: " ", bubbles: true }));
      const requests = capture.mock.callCount();
      await video.setTrack(null);
      assert.equal(camera().textContent, "Share camera");
      assert.notEqual(view.activeElement, camera());
      stop.dispatchEvent(new dom.window.KeyboardEvent("keyup", { key: " ", bubbles: true }));
      // jsdom does not synthesize the button click for Space.
      stop.click();
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(capture.mock.callCount(), requests);
      assert.equal(video.source, null);
      assert.equal(sender.track, null);
    });
  }
  const {shareBothViews} = await import("../examples/web/live-video.ts");
  const left = {readyState: 4, videoWidth: 1280, videoHeight: 720} as HTMLVideoElement;
  const right = {readyState: 4, videoWidth: 360, videoHeight: 720} as HTMLVideoElement;
  const drawImage = t.mock.fn();
  const canvas = dom.window.HTMLCanvasElement.prototype;
  const composites: typeof borrowed[] = [];
  t.mock.method(canvas, "getContext", () => ({fillRect() {}, drawImage}));
  Object.defineProperty(canvas, "captureStream", { configurable: true, value: (fps: number) => {
    assert.equal(fps, 10);
    const track = Object.assign(new EventTarget(), {kind: "video", readyState: "live", stop: t.mock.fn()});
    composites.push(track);
    return {getVideoTracks: () => [track]};
  }});
  t.after(() => Reflect.deleteProperty(canvas, "captureStream"));
  const stopFirst = await shareBothViews(widget, left, right);
  assert.deepEqual(drawImage.mock.calls[0].arguments, [left, 0, 0, 640, 360]);
  assert.deepEqual(drawImage.mock.calls[1].arguments, [right, 870, 0, 180, 360]);
  const stopSecond = await shareBothViews(widget, left, right);
  assert.equal(composites[0].stop.mock.callCount(), 1);
  await stopFirst();
  assert.equal(video.hostTrack, composites[1]);
  assert.equal(previewTrack(), composites[1]);
  await stopSecond();
  assert.equal(composites[1].stop.mock.callCount(), 1);
  assert.equal(video.hostTrack, null);
  await shareBothViews(widget, left, right);
  preference.click();
  assert.equal(composites[2].stop.mock.callCount(), 1);
  assert.ok(preview.hidden);
  assert.equal(preview.srcObject, null);
  assert.equal(camera().hidden, true);
  assert.equal(widget.liveVideo, undefined);
  assert.equal(video.signal.aborted, true);
  assert.equal(track.stop.mock.callCount(), 3);
  assert.equal(widget.host, host);
  assert.equal(view.querySelector("form")!.hidden, false);
  assert.equal(phone.hidden, true);
});

test("a semantic page opts into text and voice guidance with one attribute", async t => {
  const { WidgetVoice } = await import("../src/widget-voice.ts");
  const setup = t.mock.method(WidgetVoice.prototype, "setConnection");
  const article = document.createElement("main");
  article.innerHTML = '<h1>Guide</h1><h2>First stop</h2><p>Read this passage.</p><h2 hidden>Hidden</h2><aside data-nyx-guide-target="Third stop" id="card">A record</aside>';
  document.body.append(article);
  const widget = new NyxAssistantElement();
  widget.dataset.proxy = "/";
  widget.dataset.pageGuide = "";
  document.body.append(widget);
  t.after(() => { widget.remove(); article.remove(); });
  const app = setup.mock.calls.at(-1)!.arguments[3]!;
  widget.assistantName = "Atlas-Ω";
  assert.equal(app.name, "Atlas-Ω");
  widget.voiceName = "Atlas Omega";
  assert.equal(app.name, "Atlas Omega");
  widget.assistantName = "";
  assert.equal(app.name, "Atlas Omega");
  assert.equal(widget.shadowRoot!.querySelector(".launch")!.textContent, "Nyx 助手");
  assert.equal(app.guidedTour, true);
  assert.equal(app.screenshots, true);
  assert.equal(app.captureAfter, "show_scene");
  assert.match(app.instructions(), /read_view/);
  const tools = widget.host!.captureTools(), controller = new AbortController();
  const list = await tools.invoke("read_view", {}, controller.signal);
  assert.ok(list.ok);
  const { guideTargets } = list.value as { guideTargets: { target: string; title: string }[] };
  assert.deepEqual(guideTargets.map(row => row.title), ["Guide", "First stop", "Third stop"]);
  const second = guideTargets[1]!.target;
  const detail = await tools.invoke("read_view", {section: second}, controller.signal);
  assert.ok(detail.ok && JSON.stringify(detail.value).includes("Read this passage."));
  const node = article.querySelector("h2")!;
  node.scrollIntoView = () => undefined;
  assert.ok((await tools.invoke("show_scene", {target: second}, controller.signal)).ok);
  const reading = tools.context() as {current: {target: string}};
  assert.equal(reading.current.target, second);
  const brief = app.tourBriefings!(controller.signal);
  assert.ok(brief());
  assert.equal(brief(), undefined);
  node.remove();
  assert.equal((await tools.invoke("show_scene", {target: second}, controller.signal)).ok, false);
  widget.dataset.voiceScreenshot = "false";
  widget.dataset.voiceTour = "false";
  widget.bind(new (await import("../src/index.ts")).NyxIDConnection(new URL("/", location.href)));
  const custom = setup.mock.calls.at(-1)!.arguments[3]!;
  assert.equal(custom.guidedTour, false);
  assert.equal(custom.screenshots, false);
});
