import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AssistantHost, NyxIDConnection, z, type AgentIdentity } from "../src/index.ts";
import { TemporaryCall } from "../src/temporary-call.ts";
import type { VoiceApplication } from "../src/realtime-tools.ts";

const service = { id: "22caf9db-4c7d-4712-89e8-09c96c58489b", slug: "my-openai", catalogSlug: "llm-openai",
  label: "OpenAI", active: true, status: "active", credentialMissing: false };
const identity: AgentIdentity = { keyId: "key", name: undefined, ownerId: "owner", ownerType: undefined,
  credentialId: "child", credentialExpiresAt: null, keyExpiresAt: null, scopes: ["proxy"],
  allowAllServices: false, allowAutoConnectedServices: false, services: [service] };
const answer = { session: {id: "live_1"}, transport: {type: "webrtc", sdp: "v=0\r\nanswer"} };
const offer = "v=0\r\n" + "a=mock:payload\r\n".repeat(400);
class Track extends EventTarget {
  kind = "video";
  enabled = true;
  readyState = "live";
  stops = 0;
  onended?: () => void;
  stop() { this.stops++; this.readyState = "ended"; }
  ended() { this.readyState = "ended"; this.dispatchEvent(new Event("ended")); this.onended?.(); }
  stream() { return { getTracks: () => [this], getVideoTracks: () => [this], getAudioTracks: () => [this] } as unknown as MediaStream; }
  video() { return this as unknown as MediaStreamTrack; }
}

class Channel {
  readyState = "connecting";
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (msg: {data: string}) => void;
  onclose?: () => void;
  send(data: string) {
    const event = JSON.parse(data);
    this.sent.push(event);
    if (event.type === "session.close") queueMicrotask(() => this.emit({ type: "session.closed", reason: "close_requested" }));
  }
  open() { this.readyState = "open"; this.onopen?.(); }
  emit(event: object) { this.onmessage?.({data: JSON.stringify(event)}); }
  start() { this.open(); this.emit({type: "session.started", session: {id: "live_1"}}); }
  close() { this.readyState = "closed"; this.onclose?.(); }
}

class Peer {
  events = new Channel();
  order: string[] = [];
  audio?: Track;
  iceGatheringState = "complete";
  localDescription = { sdp: offer };
  answer?: RTCSessionDescriptionInit;
  closed = false;
  sender = {
    track: null as Track | null,
    replaceTrack: async (track: Track | null) => { this.sender.track = track; },
  };
  transceiver = { sender: this.sender, currentDirection: "sendonly" };
  addTrack(track: Track) { this.audio = track; }
  addTransceiver(kind: string, options: RTCRtpTransceiverInit) {
    this.order.push(kind + ":" + options.direction);
    return this.transceiver;
  }
  createDataChannel(label: string) { this.order.push(label); return this.events; }
  async createOffer() { this.order.push("offer"); return this.localDescription; }
  async setLocalDescription() {}
  async setRemoteDescription(answer: RTCSessionDescriptionInit) { this.answer = answer; }
  close() { this.closed = true; this.events.close(); }
}

function setup(t: TestContext, grant = identity) {
  let peer: Peer;
  const camera = new Track();
  const capture = t.mock.fn(async (_options: MediaStreamConstraints) => camera.stream());
  for (const [object, key, value] of [
    [globalThis, "window", globalThis], [globalThis, "Audio", class { pause() {} }],
    [globalThis, "RTCPeerConnection", class extends Peer { constructor() { super(); peer = this; } }],
    [navigator, "mediaDevices", { getUserMedia: capture }],
  ] as const) {
    const original = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(object, key, original) : Reflect.deleteProperty(object, key));
  }
  const failures: unknown[] = [], live: boolean[] = [], captions: string[][] = [];
  const requests: {url: URL; init: RequestInit}[] = [];
  const host = new AssistantHost({ turn: () => assert.fail("unexpected text turn") }, () => ({ rows: 2 }));
  const request = t.mock.fn(async (url: URL, init: RequestInit) => {
    requests.push({url, init});
    return init.body instanceof FormData ? new Response(answer.transport.sdp) : Response.json(answer, {status: 201});
  });
  const connection = new NyxIDConnection("https://relay.example/prefix", request as typeof fetch);
  const make = (model?: string, options: Partial<VoiceApplication> = {}) => {
    const mic = new Track();
    mic.kind = "audio";
    const call = new TemporaryCall(connection, service, muted => live.push(muted),
      (...parts) => captions.push(parts), error => { failures.push(error); void call.end(); },
      { host, instructions: () => "Speak softly.", model: () => model, ...options }, grant);
    const start = () => call.start(mic.stream());
    return {call, mic, start};
  };
  const dial = async (model?: string, options?: Partial<VoiceApplication>) => {
    const {call, mic, start} = make(model, options);
    t.after(() => call.end());
    await start();
    return {call, mic, peer, events: peer.events};
  };
  return {dial, make, get peer() { return peer; }, connection, request, requests, host, failures, live, captions, capture, camera};
}

test("a pinned Realtime call preserves multipart, opening, tool shape and captions", async t => {
  const {dial, requests, live, captions, capture} = setup(t);
  const {call, events, peer} = await dial("gpt-realtime-2.1", {guidedTour: true});
  assert.deepEqual(peer.order, ["oai-events", "offer"]);
  assert.equal(requests[0].url.href, "https://relay.example/prefix/api/v1/proxy/s/my-openai/realtime/calls?_nyxid_via=" + service.id);
  const form = requests[0].init.body as FormData;
  assert.equal(form.get("sdp"), offer);
  const session = JSON.parse(String(form.get("session")));
  assert.equal(session.type, "realtime");
  assert.equal(session.model, "gpt-realtime-2.1");
  assert.equal(session.audio.input.transcription.model, "whisper-1");
  assert.ok(session.tools.some((tool: any) => tool.name === "_tour_playback"));
  events.open();
  events.emit({type: "session.created"});
  assert.deepEqual(live, [false]);
  assert.equal(events.sent[0].response.tool_choice, "none");
  events.emit({type: "response.output_audio_transcript.done", item_id: "msg", transcript: "Hello"});
  assert.deepEqual(captions, [["msg", "assistant", "Hello"]]);
  assert.equal(call.liveVideo, undefined);
  assert.equal(capture.mock.callCount(), 0);
});

test("Live defaults and pins use scoped JSON, wait for startup and preserve overlapping captions", async t => {
  const {dial, requests, live, captions, capture} = setup(t);
  for (const model of [undefined, "latest", "gpt-live-1.2", "gpt-live-1.1"]) {
    live.length = captions.length = 0;
    const {call, events, peer, mic} = await dial(model, { guidedTour: true });
    const {url, init} = requests.at(-1)!;
    assert.equal(url.href, "https://relay.example/prefix/api/v1/proxy/s/my-openai/live/sessions?_nyxid_via=" + service.id);
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
    const {session, transport} = JSON.parse(String(init.body));
    assert.deepEqual(transport, { type: "webrtc", sdp: offer });
    assert.equal(session.model, model === "latest" ? undefined : model);
    assert.equal(session.audio, undefined);
    assert.equal(session.tools, undefined);
    assert.match(session.instructions, /Speak softly/);
    assert.match(session.instructions, /delegat/i);
    assert.equal(session.input[0].role, "developer");
    assert.equal(session.delegation.type, "responses");
    assert.ok(session.delegation.responses.tools.some((tool: any) => tool.name === "_tour_playback"));
    assert.deepEqual(peer.answer, { type: "answer", sdp: answer.transport.sdp });
    assert.equal(peer.audio, mic);
    const video = model !== "gpt-live-1.1";
    assert.equal(peer.order.includes("video:sendonly"), video);
    assert.equal(peer.order.at(-1), "offer");
    events.open();
    assert.deepEqual(live, []);
    assert.equal(call.liveVideo, undefined);
    events.emit({type: "session.started", session: { id: "live_1" }});
    assert.deepEqual(live, [false]);
    assert.equal(Boolean(call.liveVideo), video);
    assert.equal(capture.mock.callCount(), 0);
    assert.deepEqual(events.sent, []);
    for (const [speaker, delta, start_ms] of [["input", "Can", 1], ["output", "Sure", 10], ["input", " you?", 40]] as const)
      events.emit({type: "session." + speaker + "_transcript.delta", delta, start_ms, end_ms: start_ms + 20});
    assert.equal(captions[0][0], captions[2][0]);
    assert.deepEqual(captions.map(c => c.slice(1)), [["user", "Can"], ["assistant", "Sure"], ["user", "Can you?"]]);
    await call.end();
    assert.equal(events.sent.at(-1).type, "session.close");
    assert.ok(peer.closed);
    assert.equal(mic.stops, 1);
  }
});

test("one negotiated video sender replaces camera, borrows host tracks and respects external end", async t => {
  const {dial, requests, capture, camera, failures} = setup(t);
  const {call, mic, events, peer} = await dial();
  events.start();
  const video = call.liveVideo!;
  assert.equal(video.source, null);
  await call.toggleCamera();
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(capture.mock.calls[0].arguments[0].audio, false);
  assert.equal(video.source, "camera");
  assert.equal(peer.sender.track, camera);
  const first = new Track(), second = new Track();
  await video.setTrack(first.video());
  assert.equal(camera.stops, 1);
  assert.equal(video.source, "host");
  assert.equal(peer.sender.track, first);
  await assert.rejects(video.setTrack(mic.video()));
  const ended = new Track();
  ended.ended();
  await assert.rejects(video.setTrack(ended.video()));
  assert.equal(peer.sender.track, first);
  await video.setTrack(second.video());
  assert.equal(first.stops, 0);
  first.ended();
  await setImmediate();
  assert.equal(peer.sender.track, second);
  second.ended();
  await setImmediate();
  assert.equal(peer.sender.track, null);
  assert.equal(video.source, null);
  assert.equal(second.stops, 0);
  const third = new Track();
  await video.setTrack(third.video());
  await video.setTrack(null);
  assert.equal(peer.sender.track, null);
  await video.setTrack(third.video());
  await call.mute(true);
  assert.equal(mic.enabled, false);
  assert.equal(peer.sender.track, third);
  assert.equal(requests.length, 1);
  assert.deepEqual(failures, []);
  await call.end();
  assert.equal(third.stops, 0);
  assert.equal(third.enabled, true);
  assert.equal(video.signal.aborted, true);
  assert.equal(call.liveVideo, undefined);
  await assert.rejects(video.setTrack(third.video()));
});

test("camera denial, cancellation, and hangup during permission never leak capture or end the audio early", async t => {
  const {dial, capture, failures} = setup(t);
  const {call, mic, events, peer} = await dial();
  events.start();
  capture.mock.mockImplementationOnce(async () => { throw new DOMException("Denied", "NotAllowedError"); });
  await assert.rejects(call.toggleCamera());
  for (const end of [false, true]) {
    const consent = Promise.withResolvers<MediaStream>();
    const camera = new Track();
    capture.mock.mockImplementationOnce(() => consent.promise);
    const sharing = call.toggleCamera();
    if (end) await call.end();
    else await call.liveVideo!.setTrack(null);
    consent.resolve(camera.stream());
    await sharing.catch(() => {});
    assert.equal(camera.stops, 1);
    assert.equal(peer.sender.track, null);
    assert.equal(mic.stops, end ? 1 : 0);
    assert.equal(peer.closed, end);
  }
  assert.deepEqual(failures, []);
});

test("a failed video swap keeps the existing source, but a failed detach shuts down transport", async t => {
  const {dial, camera, failures} = setup(t);
  const {call, peer, events} = await dial();
  events.start();
  const host = new Track();
  await call.liveVideo!.setTrack(host.video());
  peer.sender.replaceTrack = async () => { throw Error("WebRTC error"); };
  await assert.rejects(call.liveVideo!.setTrack(new Track().video()));
  assert.equal(peer.sender.track, host);
  assert.equal(call.liveVideo!.source, "host");
  assert.equal(camera.stops, 0);
  assert.equal(failures.length, 0);
  await assert.rejects(call.liveVideo!.setTrack(null));
  assert.equal(peer.closed, true);
  assert.equal(host.stops, 0);
  assert.equal(failures.length, 1);
});

const item = (name: string, args: string, call_id = name) =>
  ({type: "function_call", name, arguments: args, call_id, status: "completed"});
function backend(events: Channel, delegation = "d1", id = "r1") {
  const emit = (event: object) => events.emit({type: "response.event", delegation_id: delegation, event});
  return {
    start() { emit({type: "response.created", response: {id, status: "in_progress"}}); },
    item(value: object) { emit({type: "response.output_item.done", item: value}); },
    finish(status = "completed") { emit({type: "response." + status, response: {id, status, output: []}}); },
  };
}

test("Live waits for completed nested items, checks bindings, deduplicates and continues once", async t => {
  const {host, dial, failures, requests} = setup(t);
  const execute = t.mock.fn(() => ({ok: true, value: 42} as const));
  const register = () => host.registerTool({name: "lookup", description: "read", parameters: z.object({key: z.string()}), execute});
  const remove = register();
  const {events} = await dial();
  const turn = backend(events);
  const call = item("lookup", '{"key":"id"}');
  turn.start(); turn.item(call); turn.finish();
  events.start();
  const tools = JSON.parse(String(requests[0].init.body)).session.delegation.responses.tools;
  assert.deepEqual(tools.map((tool: any) => tool.name), ["lookup", "_page_context"]);
  assert.equal(tools[0].strict, false);
  events.emit({type: "response.done", response: {status: "completed", output: [call]}});
  const cancelled = backend(events, "other");
  cancelled.start(); cancelled.item(call); cancelled.finish("cancelled");
  turn.start(); turn.item(call);
  turn.item(item("lookup", "{}", "bad"));
  turn.item(item("_nyx_services", '{"request":"no"}'));
  turn.item(item("_page_context", "{}"));
  backend(events, "d1", "wrong-id").finish();
  await setImmediate();
  assert.equal(execute.mock.callCount(), 0);
  turn.finish(); turn.finish();
  await setImmediate();
  assert.equal(execute.mock.callCount(), 1);
  assert.deepEqual(events.sent.map(e => e.type), [...Array(4).fill("response.item.create"), "response.create"]);
  assert.equal(new Set(events.sent.map(e => e.event_id)).size, 5);
  assert.deepEqual(events.sent.slice(0, 4).map(e => e.item.call_id), ["lookup", "bad", "_nyx_services", "_page_context"]);
  assert.equal(JSON.parse(events.sent[0].item.output).value, 42);
  assert.equal(JSON.parse(events.sent[1].item.output).code, "invalid_arguments");
  assert.equal(JSON.parse(events.sent[2].item.output).code, "tool_unavailable");
  assert.deepEqual(JSON.parse(events.sent[3].item.output).value, {rows: 2});
  remove(); register();
  turn.start(); turn.item(call); turn.item({...call, call_id: "removed"}); turn.finish();
  await setImmediate();
  assert.equal(JSON.parse(events.sent.at(-2).item.output).code, "tool_unavailable");
  assert.equal(execute.mock.callCount(), 1);
  assert.deepEqual(failures, []);
});

test("hanging up aborts a delegated action and suppresses queued work and late results", async t => {
  const {host, dial} = setup(t);
  const started = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  let count = 0;
  host.registerTool({name: "wait", description: "Wait", parameters: z.object({}), async execute(_, signal) {
    count++; started.resolve(signal); await release.promise; return {ok: true, value: "done"};
  }});
  const {call, events} = await dial();
  events.start();
  const turn = backend(events);
  turn.start(); turn.item(item("wait", "{}")); turn.item(item("wait", "{}", "second")); turn.finish();
  const signal = await started.promise;
  const close = call.end();
  assert.equal(signal.aborted, true);
  release.resolve();
  await close;
  await setImmediate();
  assert.equal(count, 1);
  assert.deepEqual(events.sent.map(e => e.type), ["session.close"]);
});

test("a delayed replacement cannot overwrite a subsequent detach or outlive a call", async t => {
  const {dial, failures} = setup(t);
  for (const hangup of [true, false]) {
    const {call, peer, events} = await dial();
    events.start();
    const track = new Track(), video = call.liveVideo!;
    const applied = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    peer.sender.replaceTrack = async next => {
      if (next) { started.resolve(); await applied.promise; }
      peer.sender.track = next;
    };
    const attach = video.setTrack(track.video());
    await started.promise;
    const stop = hangup ? call.end() : video.setTrack(null);
    applied.resolve();
    if (hangup) await assert.rejects(attach);
    else await attach;
    await stop;
    assert.equal(video.source, null);
    assert.equal(peer.sender.track, null);
    assert.equal(track.stops, 0);
  }
  assert.deepEqual(failures, []);
});

test("revocation and a lost channel release SDK captures and make old controls unusable", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {dial, connection, failures, camera} = setup(t);
  t.mock.method(connection, "getAgentIdentity", async () => ({...identity, services: [{...service, slug: "changed"}]}));
  const {events, call, mic, peer} = await dial();
  events.start();
  const video = call.liveVideo!;
  await call.toggleCamera();
  t.mock.timers.tick(15000);
  await setImmediate();
  assert.equal((failures[0] as any).key, "voiceAccessLost");
  assert.ok(video.signal.aborted);
  assert.ok(peer.closed);
  assert.equal(camera.stops, 1);
  assert.equal(mic.stops, 1);
  const next = await dial();
  next.events.start();
  const host = new Track();
  await assert.rejects(video.setTrack(host.video()));
  await next.call.liveVideo!.setTrack(host.video());
  next.events.close();
  assert.equal(host.stops, 0);
  assert.ok(next.peer.closed);
  assert.equal(next.mic.stops, 1);
  assert.equal(next.call.liveVideo, undefined);
});

test("missing session.started times out, rejected video remains audio-only, close is bounded", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {dial, failures, live, capture} = setup(t);
  const first = await dial();
  first.events.open();
  first.events.emit({type: "session.created"});
  t.mock.timers.tick(30000);
  assert.equal((failures[0] as any).key, "timeout");
  assert.deepEqual(live, []);
  assert.ok(first.peer.closed);
  const {call, events, peer, mic} = await dial();
  peer.transceiver.currentDirection = "inactive";
  events.start();
  assert.equal(call.liveVideo, undefined);
  await assert.rejects(call.toggleCamera());
  assert.equal(capture.mock.callCount(), 0);
  events.send = data => events.sent.push(JSON.parse(data));
  const close = call.end();
  assert.equal(mic.stops, 1);
  assert.equal(events.sent[0].type, "session.close");
  assert.equal(peer.closed, false);
  t.mock.timers.tick(2000);
  await close;
  assert.equal(peer.closed, true);
});

test("bad startup answers and late HTTP results cannot install remote media or redial", async t => {
  const harness = setup(t);
  const {request, make} = harness;
  for (const bad of [new Response("error", {status: 429}), new Response("v=0"),
    Response.json({...answer, session: {}}), Response.json({...answer, transport: {type: "webrtc", sdp: "invalid"}}),
    Response.json({...answer, transport: {type: "webrtc", sdp: "v=0\r\n" + "a".repeat(65536)}})]) {
    request.mock.mockImplementationOnce(async () => bad);
    const {call, start, mic} = make();
    await assert.rejects(start());
    assert.equal(harness.peer.answer, undefined);
    assert.equal(mic.stops, 1);
    assert.equal(harness.peer.closed, true);
    await call.end();
  }
  const received = Promise.withResolvers<RequestInit>(), late = Promise.withResolvers<Response>();
  request.mock.mockImplementationOnce(async (_, init) => { received.resolve(init); return late.promise; });
  const {call, start} = make();
  const starting = start();
  const init = await received.promise;
  await call.end();
  assert.equal(init.signal?.aborted, true);
  late.resolve(Response.json(answer));
  await assert.rejects(starting);
  assert.equal(harness.peer.answer, undefined);
  assert.equal(request.mock.callCount(), 6);
});

test("Live tour defers through pending tool work and speech, then reads once and releases on pause", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {dial, host} = setup(t);
  const periods: AbortSignal[] = [];
  host.registerTool({name: "lookup", description: "Lookup", parameters: z.object({}), execute: () => ({ok: true, value: "result"})});
  const read = t.mock.fn(() => ({summary: "host update", lookupTool: "lookup"}));
  const {events} = await dial(undefined, {guidedTour: true, tourBriefings: signal => { periods.push(signal); return read; }});
  events.start();
  const turn = backend(events);
  turn.start(); turn.item(item("_tour_playback", '{"active":true}')); turn.finish();
  await setImmediate();
  assert.equal(periods.length, 1);
  t.mock.timers.tick(5000);
  assert.equal(read.mock.callCount(), 0, "wait for backend continuation");
  const next = backend(events, "d1", "r2");
  next.start(); next.finish();
  await setImmediate();
  t.mock.timers.tick(4000);
  events.emit({ type: "session.output_transcript.delta", delta: "Here", start_ms: 10, end_ms: 30 });
  t.mock.timers.tick(4000);
  events.emit({ type: "session.input_transcript.delta", delta: "OK", start_ms: 40, end_ms: 60 });
  t.mock.timers.tick(4000);
  assert.equal(read.mock.callCount(), 0);
  t.mock.timers.tick(500);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(events.sent.slice(-3).map(e => e.type), ["session.thinking.append", "response.item.create", "response.create"]);
  assert.match(events.sent.at(-2).item.content[0].text, /lookup/);
  assert.equal(events.sent.at(-1).response, undefined);
  turn.start(); turn.item(item("_tour_playback", '{"active":false}', "pause")); turn.finish();
  await setImmediate();
  assert.equal(periods[0].aborted, true);
  t.mock.timers.tick(5000);
  assert.equal(read.mock.callCount(), 1);
});

test("repeated mocked calls release each peer and microphone with one offer per call", async t => {
  const harness = setup(t);
  harness.host.registerTool({name: "check", description: "Read", parameters: z.object({}), execute: () => ({ok: true, value: 1})});
  const samples = new Map<string, number[]>([["gpt-realtime", []], ["latest", []]]);
  for (let round = 0; round < 110; round++) {
    const order = [...samples.keys()];
    if (round % 2) order.reverse();
    for (const model of order) {
      const begin = performance.now();
      const {call, mic, start} = harness.make(model);
      await start();
      const peer = harness.peer;
      if (model === "latest") peer.events.start();
      else peer.events.open();
      await call.end();
      const elapsed = performance.now() - begin;
      if (round >= 10) samples.get(model)!.push(elapsed);
      assert.equal(peer.closed, true);
      assert.equal(mic.stops, 1);
    }
  }
  assert.equal(harness.requests.length, 220);
  assert.equal(harness.live.length, 220);
  assert.equal(harness.capture.mock.callCount(), 0);
  assert.deepEqual(harness.failures, []);
  for (const [model, times] of samples) {
    times.sort((a, b) => a - b);
    t.diagnostic(model + " 100 mocked calls, " + offer.length + " B SDP, median " +
      ((times[49] + times[50]) / 2).toFixed(3) + " ms, p95 " + times[94].toFixed(3) + " ms");
  }
});

test("Live can ask Nyx only through the captured Nyx service and keeps its own conversation", async t => {
  const nyx = {...service, id: "82caf9db-4c7d-4712-89e8-09c96c58489b", slug: "my-nyx", catalogSlug: "llm-nyx"};
  const {dial, request, requests, failures} = setup(t, {...identity, services: [service, nyx]});
  const {events} = await dial();
  const {tools} = JSON.parse(String(requests[0].init.body)).session.delegation.responses;
  assert.ok(tools.some((tool: any) => tool.name === "_nyx_services"));
  events.start();
  const nyxCalls: string[] = [];
  request.mock.mockImplementation(async (url, init) => {
    assert.equal(url.href, "https://relay.example/prefix/api/v1/proxy/s/my-nyx/v1/responses?_nyxid_via=" + nyx.id);
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "nyxagent/chat");
    assert.equal(body.conversation, nyxCalls.length ? "nyx-conversation" : undefined);
    nyxCalls.push(JSON.parse(body.input).input.text);
    return Response.json({id: "reply", conversation: {id: "nyx-conversation"}, status: "completed",
      output: [{type: "message", role: "assistant", content: [{type: "output_text", text: "verified"}]}]});
  });
  for (const request of ["first", "next"]) {
    const turn = backend(events, "d1", request);
    turn.start(); turn.item(item("_nyx_services", JSON.stringify({request}), request)); turn.finish();
    await setImmediate();
    assert.equal(JSON.parse(events.sent.at(-2).item.output).value, "verified");
  }
  assert.deepEqual(nyxCalls, ["first", "next"]);
  assert.deepEqual(failures, []);
});

test("the SDK never activates video on a mismatched Live session", async t => {
  const {dial, failures, live, capture} = setup(t);
  const {events, call, peer, mic} = await dial();
  events.open();
  events.emit({type: "session.started", session: {id: "live_other"}});
  assert.deepEqual(live, []);
  assert.equal(call.liveVideo, undefined);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(mic.stops, 1);
  assert.equal(peer.closed, true);
  assert.equal(failures.length, 1);
});

test("an ended camera clears sharing, and a failed camera attach releases the capture", async t => {
  const {dial, camera, capture, failures} = setup(t);
  const {call, events, peer, mic} = await dial();
  events.start();
  await call.toggleCamera();
  camera.ended();
  await setImmediate();
  assert.equal(call.liveVideo!.source, null);
  assert.equal(peer.sender.track, null);
  assert.deepEqual(events.sent.map(e => e.type), ["session.instructions.append", "session.instructions.append"]);
  assert.equal(events.sent[1].delegation_id, null);
  assert.match(events.sent[1].content, /no live view/i);
  const retry = new Track();
  capture.mock.mockImplementationOnce(async () => retry.stream());
  peer.sender.replaceTrack = async track => { if (track) throw new DOMException("Unsupported", "InvalidModificationError"); };
  await assert.rejects(call.toggleCamera(), {name: "InvalidModificationError"});
  assert.equal(retry.stops, 1);
  assert.equal(call.liveVideo!.source, null);
  assert.equal(mic.stops, 0);
  assert.equal(peer.closed, false);
  assert.deepEqual(failures, []);
});

test("a host replacement supersedes a blocked camera prompt even when permission arrives late", async t => {
  const {dial, capture, camera, failures} = setup(t);
  const {call, peer, events} = await dial();
  events.start();
  const permission = Promise.withResolvers<MediaStream>();
  capture.mock.mockImplementationOnce(() => permission.promise);
  const prompt = call.toggleCamera();
  const host = new Track();
  await call.liveVideo!.setTrack(host.video());
  permission.resolve(camera.stream());
  await prompt;
  assert.equal(camera.stops, 1);
  assert.equal(host.stops, 0);
  assert.equal(peer.sender.track, host);
  assert.equal(call.liveVideo!.source, "host");
  assert.deepEqual(failures, []);
});
