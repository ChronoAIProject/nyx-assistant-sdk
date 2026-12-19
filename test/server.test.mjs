import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { sdkServer } from "../server/server.mjs";

test("static server accepts any origin for scoped child requests and Responses streams", async t => {
  const origin = "https://new-site.example";
  const requests = [];
  const server = sdkServer({ upstreamOrigin: "https://id.example",
    request: async (url, options) => {
      const headers = new Headers(options.headers);
      requests.push({ url, headers, method: options.method });
      if (url.endsWith("/self") && headers.get("authorization") !== "Bearer child") return Response.json({}, { status: 401 });
      if (url.endsWith("/responses")) return new Response("data: reply\n\n", { headers: { "content-type": "text/event-stream" } });
      return Response.json({ ok: true }, { headers: { "set-cookie": "private=1" } });
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + "/api/v1/";
  const path = base + "proxy/s/llm-nyx/v1/responses";
  const post = { method: "POST", headers: { origin, authorization: "Bearer child", "content-type": "application/json", "idempotency-key": "example" }, body: "{}" };
  const preflightHeaders = { origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type,idempotency-key" };
  const pre = await fetch(path, { method: "OPTIONS", headers: preflightHeaders });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  assert.equal(pre.headers.get("access-control-allow-methods"), "POST");
  assert.match(pre.headers.get("access-control-allow-headers"), /\bauthorization\b/);
  assert.equal(pre.headers.has("access-control-allow-credentials"), false);
  for (const headers of [
    { ...preflightHeaders, "Access-Control-Request-Method": "DELETE" },
    { ...preflightHeaders, "Access-Control-Request-Headers": "x-unsupported" },
  ]) assert.equal((await fetch(path, { method: "OPTIONS", headers })).status, 403);
  assert.equal(requests.length, 0);
  const result = await fetch(path, post);
  assert.equal(result.headers.get("access-control-allow-origin"), "*");
  assert.equal(await result.text(), "data: reply\n\n");
  assert.equal(result.headers.get("content-type"), "text/event-stream");
  assert.deepEqual(requests.map(row => new URL(row.url).pathname), ["/api/v1/auth/agent-key/self", "/api/v1/proxy/s/llm-nyx/v1/responses"]);
  assert.equal(requests[1].headers.get("idempotency-key"), "example");
  assert.equal(requests[1].headers.has("origin"), false);
  const denied = await fetch(path, { ...post, headers: { ...post.headers, authorization: "Bearer parent" } });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("access-control-allow-origin"), "*");
  assert.equal((await fetch(path, { ...post, headers: { ...post.headers, cookie: "session=fixture" } })).status, 403);
  for (const operation of ["request", "poll"]) {
    const result = await fetch(base + "auth/agent-key/" + operation, {
      method: "POST", headers: { origin: "https://another-site.example", "content-type": "application/json" }, body: "{}",
    });
    assert.equal(result.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await result.json(), { ok: true });
    assert.equal(new URL(requests.at(-1).url).pathname, "/api/v1/auth/agent-key/" + operation);
  }
  for (const method of ["GET", "DELETE"]) {
    const child = await fetch(base + "auth/agent-key/self", { method, headers: { origin: "null", authorization: "Bearer child" } });
    assert.equal(child.headers.get("access-control-allow-origin"), "*");
    assert.equal(child.headers.has("set-cookie"), false);
    assert.deepEqual(await child.json(), { ok: true });
    assert.equal(requests.at(-1).method, method);
  }
  assert.equal((await fetch(base + "auth/agent-key/approve", post)).status, 404);
  assert.equal((await fetch(path + "/original", { headers: { origin, authorization: "Bearer child" } })).status, 200);
});

for (const event of ["deadline", "browser disconnect"]) {
  test(`Responses handles ${event} while waiting for downstream drain`, { timeout: 3_000 }, async t => {
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", milliseconds => {
      assert.equal(milliseconds, 300_000);
      return deadline.signal;
    });
    const stalled = Promise.withResolvers();
    const turn = Promise.withResolvers();
    let upstreamSignal;
    const server = sdkServer({ upstreamOrigin: "https://id.example",
      request: async (url, options) => {
        if (url.endsWith("/self")) return new Response();
        if (options.method === "GET") return Response.json(await turn.promise);
        upstreamSignal = options.signal;
        let started = false;
        return new Response(new ReadableStream({
          pull(controller) {
            if (!started) {
              started = true;
              controller.enqueue(new TextEncoder().encode("data: reply\n\n"));
              return;
            }
            controller.close();
            turn.resolve("reply");
          },
          cancel() { turn.resolve(null); },
        }, { highWaterMark: 0 }));
      },
    });
    server.prependOnceListener("request", (_req, res) => {
      t.mock.method(res, "write", () => {
        stalled.resolve();
        return false;
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    const path = `http://127.0.0.1:${server.address().port}/api/v1/proxy/s/llm-nyx/v1/responses`;
    const authorization = "Bearer child";
    const response = await fetch(path, {
      method: "POST", headers: { authorization, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(response.status, 200);
    await stalled.promise;
    if (event === "deadline") {
      deadline.abort();
      await assert.rejects(response.text());
      assert.equal(await turn.promise, null);
    } else {
      await response.body.cancel();
      assert.equal(await turn.promise, "reply");
      assert.equal(upstreamSignal.aborted, false);
      const recovered = await fetch(path + "/original", { headers: { authorization } });
      assert.equal(await recovered.json(), "reply");
    }
  });
}

test("browser voice uses a fixed upstream and authenticates the stream with the delivered child", { timeout: 8000 }, async t => {
  const { createRequire } = await import("node:module");
  const require = createRequire(new URL("../server/package.json", import.meta.url));
  const { WebSocket, WebSocketServer } = require("ws");
  const { createServer } = await import("node:http");
  const origin = "https://widget.example";
  const service = "22caf9db-4c7d-4712-89e8-09c96c58489b";
  const session = "c681b53d-dbb6-4d84-82d5-96a30df3de47";
  const path = "/api/v1/proxy/nyxbot-voice/" + service + "/voice/";
  const remote = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer child") res.writeHead(401);
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await once(remote, "listening");
  const sockets = new WebSocketServer({ server: remote });
  sockets.on("connection", (ws, req) => {
    assert.equal(req.headers.authorization, "Bearer child");
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.url, path + "sessions/" + session + "/stream");
    ws.send('{"type":"snapshot"}');
    ws.on("message", (data, binary) => ws.send(data, { binary }));
  });
  const relay = sdkServer({ upstreamOrigin: "http://127.0.0.1:" + remote.address().port }).listen(0, "127.0.0.1");
  await once(relay, "listening");
  const base = "http://127.0.0.1:" + relay.address().port;
  const headers = { origin, authorization: "Bearer child" };
  t.after(() => { for (const ws of sockets.clients) ws.terminate(); sockets.close(); remote.close(); relay.close(); });
  const options = await fetch(base + path + "options?conversation_id=one", { headers });
  assert.equal(options.status, 200);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
  assert.equal((await fetch(base + path + "sessions", { headers })).status, 405);
  assert.equal((await fetch(base + path + "agents", { headers: { ...headers, authorization: "Bearer parent" } })).status, 401);
  const url = base.replace("http:", "ws:") + path + "sessions/" + session + "/stream";
  const unauthorized = new WebSocket(url, { origin });
  await once(unauthorized, "open");
  const closed = once(unauthorized, "close");
  unauthorized.send(JSON.stringify({ type: "authenticate", credential: "parent" }));
  assert.equal((await closed)[0], 1006);
  const ws = new WebSocket(url, { origin });
  await once(ws, "open");
  const ready = once(ws, "message");
  ws.send(JSON.stringify({ type: "authenticate", credential: "child" }));
  assert.equal((await ready)[0].toString(), '{"type":"snapshot"}');
  const reply = once(ws, "message");
  ws.send(Buffer.from([33, 12, 0, 42]));
  const [bytes, binary] = await reply;
  assert.equal(binary, true);
  assert.deepEqual(bytes, Buffer.from([33, 12, 0, 42]));
  ws.close();
  await once(ws, "close");
});

test("temporary voice forwards SDP only to the selected OpenAI connection", async t => {
  const requests = [];
  const server = sdkServer({ upstreamOrigin: "https://id.example", request: async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/self")) return Response.json({api_key:{effective_services:[
      {id:"22caf9db-4c7d-4712-89e8-09c96c58489b",slug:"llm-openai",is_active:true},
    ]}});
    return new Response("v=0", { headers: { "Content-Type": "application/sdp" } });
  } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const path = "/api/v1/proxy/s/llm-openai/realtime/calls";
  const query = "?_nyxid_via=22caf9db-4c7d-4712-89e8-09c96c58489b";
  const form = new FormData();
  form.set("sdp", "v=0");
  const post = { method: "POST", headers: { Authorization: "Bearer child" }, body: form };
  for (const target of [path, path + query + "&model=other", path + "?_nyxid_via=unknown"]) {
    assert.equal((await fetch(base + target, post)).status, 404);
  }
  assert.equal((await fetch(base + path + query, { method: "POST", body: form })).status, 401);
  assert.equal((await fetch(base + path + query, { ...post, body: "{}" })).status, 415);
  assert.equal(requests.length, 0);
  const answer = await fetch(base + path + query, post);
  assert.equal(await answer.text(), "v=0");
  assert.deepEqual(requests.map(r => r.url), ["https://id.example/api/v1/auth/agent-key/self", "https://id.example" + path + query]);
  assert.match(requests[1].options.headers.get("content-type"), /^multipart\/form-data; boundary=/);
  assert.match(requests[1].options.body.toString(), /name="sdp"/);
});

const openAI = { id: "22caf9db-4c7d-4712-89e8-09c96c58489b", slug: "my-openai",
  catalog_service_slug: "llm-openai", is_active: true, status: "active" };
const livePath = "/api/v1/proxy/s/my-openai/live/sessions";
const via = "?_nyxid_via=" + openAI.id;
const answer = { session: { id: "live_123" }, transport: { type: "webrtc", sdp: "v=0\r\nanswer" } };
const offer = { session: { instructions: "Hello", delegation: { type: "responses", responses: {
  tools: [{type: "function", name: "_page_context", parameters: {type: "object"}}],
} } }, transport: { type: "webrtc", sdp: "v=0\r\no=offer" } };
const liveHeaders = { authorization: "Bearer child", "content-type": "application/json" };
const livePost = (payload = offer) => ({ method: "POST", headers: liveHeaders, body: JSON.stringify(payload) });

async function liveRelay(t, config = {}) {
  const requests = [];
  const identity = { credential_id: "child", api_key: { scopes: "read proxy", effective_services: [openAI] } };
  const relay = sdkServer({ upstreamOrigin: "https://id.example", request: async (url, options) => {
    requests.push({url, options});
    if (url.endsWith("/self")) return Response.json(identity);
    return Response.json(answer, {status: 201});
  }, ...config }).listen(0, "127.0.0.1");
  await once(relay, "listening");
  t.after(() => new Promise(resolve => { relay.close(resolve); relay.closeAllConnections(); }));
  const base = "http://127.0.0.1:" + relay.address().port;
  return { requests, identity, base, url: base + livePath + via };
}

test("Live resolves only default selections, retains exact connection, SDP, tools and pinned versions", async t => {
  for (const config of [{}, { liveModel: "gpt-live-1.3", responsesModel: "gpt-6-sol" }]) {
    const { requests, url } = await liveRelay(t, config);
    for (const model of [undefined, "latest", "gpt-live-1.1", "gpt-live-1.2-2026-10-01"]) {
      const result = await fetch(url, livePost({...offer, session: {...offer.session, model}}));
      assert.equal(result.status, 201);
      assert.deepEqual(await result.json(), answer);
      assert.deepEqual(requests.map(r => r.url), ["https://id.example/api/v1/auth/agent-key/self",
        "https://id.example" + livePath + via]);
      for (const {options} of requests) {
        assert.equal(new Headers(options.headers).get("authorization"), "Bearer child");
        assert.equal(options.redirect, "error");
      }
      const sent = JSON.parse(requests[1].options.body.toString());
      assert.deepEqual(sent.transport, offer.transport);
      assert.equal(sent.session.model, model && model !== "latest" ? model : config.liveModel ?? "gpt-live-1.2");
      assert.equal(sent.session.instructions, "Hello");
      assert.equal(sent.session.delegation.responses.model, config.responsesModel ?? "gpt-6-luna");
      assert.deepEqual(sent.session.delegation.responses.tools, offer.session.delegation.responses.tools);
      requests.length = 0;
    }
  }
});

test("Live checks child, exact grant, scoped path and JSON before forwarding", async t => {
  const { requests, identity, base, url } = await liveRelay(t);
  assert.equal((await fetch(url, {method: "OPTIONS", headers: {origin: "https://site.example",
    "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type"}})).status, 204);
  for (const target of [livePath, livePath + via + "&model=latest", livePath + via + via, livePath + "/other" + via]) {
    assert.equal((await fetch(base + target, livePost())).status, 404);
  }
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, {...livePost(), headers: {}})).status, 401);
  assert.equal((await fetch(url, {...livePost(), headers: {...liveHeaders, cookie: "other"}})).status, 403);
  assert.equal((await fetch(url, {...livePost(), headers: {...liveHeaders, "content-type": "multipart/form-data"}})).status, 415);
  assert.equal((await fetch(url, {...livePost(), body: "x".repeat(1024 * 1024 + 1)})).status, 413);
  assert.equal((await fetch(url, {...livePost(), body: "{"})).status, 400);
  for (const payload of [null, {}, {...offer, session: []}, {...offer, transport: {type: "webrtc", sdp: "bad"}},
    {...offer, transport: {type: "websocket", sdp: "v=0"}}, {...offer, session: {model: "gpt-realtime"}},
    {...offer, session: {model: null}}, {...offer, session: {store: true}},
    {...offer, session: {delegation: {type: "responses", responses: {tools: [{type: "web_search"}]}}}},
  ]) assert.equal((await fetch(url, livePost(payload))).status, 400);
  assert.equal(requests.length, 0);
  for (const change of [{id: "other"}, {slug: "other"}, {catalog_service_slug: "llm-nyx"},
    {is_active: false}, {status: "disabled"}, {credential_missing: true}]) {
    identity.api_key.effective_services = [{...openAI, ...change}];
    assert.equal((await fetch(url, livePost())).status, 403);
  }
  identity.api_key.effective_services = [openAI];
  identity.api_key.scopes = "read";
  assert.equal((await fetch(url, livePost())).status, 403);
  assert.ok(requests.every(r => r.url.endsWith("/self")));
  assert.throws(() => sdkServer({upstreamOrigin: "https://id.example", liveModel: "latest"}), /model/i);
});

test("Live propagates rejection exactly once and cancels an abandoned upstream exchange", {timeout: 5000}, async t => {
  const entered = Promise.withResolvers(), abandoned = Promise.withResolvers();
  let posts = 0;
  const {url} = await liveRelay(t, {request: async (url, {signal}) => {
    if (url.endsWith("/self")) return Response.json({credential_id: "child", api_key: {scopes: "proxy", effective_services: [openAI]}});
    if (++posts === 1) return new Response("model access denied", {status: 403});
    if (posts === 2) throw new TypeError("connection reset");
    entered.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      abandoned.resolve();
      reject(signal.reason);
    }, {once: true}));
  }});
  const denied = await fetch(url, livePost());
  assert.equal(denied.status, 403);
  assert.equal(await denied.text(), "model access denied");
  const unavailable = await fetch(url, livePost());
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), {error: "nyxid_unavailable"});
  const browser = new AbortController();
  const pending = fetch(url, {...livePost(), signal: browser.signal});
  await entered.promise;
  browser.abort();
  await assert.rejects(pending, {name: "AbortError"});
  await abandoned.promise;
  assert.equal(posts, 3);
});

test("repeated Live and pinned Realtime calls verify the grant on each offer", async t => {
  let checks = 0, offers = 0;
  const {base, url} = await liveRelay(t, {request: async (url, init) => {
    if (url.endsWith("/self")) {
      checks++;
      return Response.json({credential_id: "child", api_key: {scopes: "proxy", effective_services: [openAI]}});
    }
    assert.equal(++offers, checks);
    assert.equal(init.headers.get("authorization"), "Bearer child");
    return url.includes("/live/sessions") ? Response.json(answer, {status: 201}) : new Response(answer.transport.sdp);
  }});
  const sdp = "v=0\r\n" + "a=mock:payload\r\n".repeat(400);
  const live = livePost({...offer, transport: {...offer.transport, sdp}});
  const form = new FormData();
  form.set("sdp", sdp);
  form.set("session", JSON.stringify({type: "realtime", model: "gpt-realtime", instructions: offer.session.instructions,
    tools: offer.session.delegation.responses.tools}));
  const trials = [
    {name: "Live", url, options: live, timings: []},
    {name: "Realtime", url: base + "/api/v1/proxy/s/my-openai/realtime/calls" + via,
      options: {method: "POST", headers: {authorization: "Bearer child"}, body: form}, timings: []},
  ];
  for (let round = 0; round < 110; round++) {
    for (const trial of trials.reverse()) {
      const before = performance.now();
      const result = await fetch(trial.url, trial.options);
      const payload = await result.text();
      const elapsed = performance.now() - before;
      assert.equal(result.ok, true);
      assert.equal(trial.name === "Live" ? JSON.parse(payload).transport.sdp : payload, answer.transport.sdp);
      if (round >= 10) trial.timings.push(elapsed);
    }
  }
  assert.equal(checks, 220);
  assert.equal(offers, 220);
  for (const {name, timings} of trials) {
    timings.sort((a, b) => a - b);
    t.diagnostic(name + " 100 loopback requests, " + sdp.length + " B SDP, median " +
      ((timings[49] + timings[50]) / 2).toFixed(3) + " ms, p95 " + timings[94].toFixed(3) + " ms");
  }
});
