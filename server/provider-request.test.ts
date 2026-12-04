import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { provider } from "./provider.ts";
import {
  normalizeProviderUrl,
  permittedProviderAddress,
  personalProviderRequest,
} from "./provider-request.ts";

let base = "";
let redirectsFollowed = 0;
let lastBody: any;
let lastAuthorization = "";
let interrupted = false;
const fixture = createServer((request, response) => {
  if (request.url === "/redirect") {
    response.writeHead(302, { location: base + "/redirect-target" });
    response.end();
    return;
  }
  if (request.url === "/redirect-target") {
    redirectsFollowed++;
    response.end("redirect target must not receive credentials");
    return;
  }
  if (request.url === "/huge") {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(Buffer.alloc(2 * 1024 * 1024 + 1, "a"));
    return;
  }
  if (request.url === "/hanging") {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("partial");
    response.on("close", () => {
      interrupted = true;
    });
    return;
  }
  if (request.url === "/status-error") {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":"fake-upstream-secret-key"}');
    return;
  }
  if (request.url === "/malformed/chat/completions") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: {fake-upstream-secret-key}\n\n");
    return;
  }
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (part) => {
    body += part;
  });
  request.on("end", () => {
    lastBody = JSON.parse(body || "{}");
    lastAuthorization = String(request.headers.authorization);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const frames = [
      { choices: [{ delta: { content: "本地" }, finish_reason: null }] },
      {
        choices: [{ delta: { content: "模型" }, finish_reason: "stop" }],
        usage: { total_tokens: 8 },
      },
    ];
    response.end(
      frames
        .map((value) => "data: " + JSON.stringify(value) + "\n\n")
        .join("") + "data: [DONE]\n\n",
    );
  });
});
before(async () => {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const address = fixture.address();
  assert.ok(address && typeof address !== "string");
  base = "http://127.0.0.1:" + address.port;
});
after(async () => {
  fixture.closeAllConnections();
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
});

test("private networks require explicit deployment opt-in and metadata/link-local remain blocked", () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "192.168.1.1",
    "172.16.1.1",
    "::1",
    "fd01::1",
    "::ffff:127.0.0.1",
  ]) {
    assert.equal(permittedProviderAddress(address), false, address);
    assert.equal(permittedProviderAddress(address, true), true, address);
  }
  for (const address of [
    "169.254.169.254",
    "100.100.100.200",
    "168.63.129.16",
    "::ffff:169.254.169.254",
    "fe80::1",
    "fd00:ec2::254",
  ]) {
    assert.equal(permittedProviderAddress(address), false, address);
    assert.equal(permittedProviderAddress(address, true), false, address);
  }
  assert.equal(permittedProviderAddress("8.8.8.8"), true);
  assert.equal(permittedProviderAddress("2606:4700:4700::1111"), true);
  assert.throws(() => normalizeProviderUrl(base + "/v1"));
  assert.equal(normalizeProviderUrl(base + "/v1/", true), base + "/v1");
  assert.equal(
    normalizeProviderUrl("http://192.168.1.20:11434/v1", true),
    "http://192.168.1.20:11434/v1",
  );
  assert.throws(() => normalizeProviderUrl("http://8.8.8.8/v1", true));
  assert.throws(() => normalizeProviderUrl("http://169.254.169.254/v1", true));
  assert.throws(() =>
    normalizeProviderUrl("https://example.com/v1?apiKey=secret", true),
  );
});

test("validated DNS addresses are supplied to the actual connection and local SSE output stays compatible", async () => {
  let resolutions = 0;
  const customRequest = personalProviderRequest(true, async (host) => {
    resolutions++;
    assert.equal(host, "model.example");
    return [{ address: "127.0.0.1", family: 4 }];
  });
  const endpoint = base.replace("127.0.0.1", "model.example");
  const deltas: string[] = [];
  const result = await provider({
    baseUrl: endpoint + "/v1",
    model: "local-model",
    apiKey: "fake-local-key",
    tokenLimitField: "max_tokens",
    request: customRequest,
  })([{ role: "user", content: "测试本地模型" }], {
    maxTokens: 40,
    signal: AbortSignal.timeout(3_000),
    delta: async (text) => {
      deltas.push(text);
    },
  });
  assert.equal(resolutions, 1);
  assert.equal(lastAuthorization, "Bearer fake-local-key");
  assert.equal(lastBody.max_tokens, 40);
  assert.equal(lastBody.max_completion_tokens, undefined);
  assert.equal(lastBody.stream, true);
  assert.deepEqual(deltas, ["本地", "本地模型"]);
  assert.deepEqual(result, { text: "本地模型", tokens: 8 });
});

test("DNS lookup rejects private and mixed records before connecting, including HTTP names resolving to public IPs", async () => {
  for (const addresses of [
    [{ address: "127.0.0.1", family: 4 }],
    [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ],
    [{ address: "169.254.169.254", family: 4 }],
  ]) {
    await assert.rejects(
      personalProviderRequest(false, async () => addresses)(
        new URL("https://model.example/v1"),
        { method: "POST", signal: AbortSignal.timeout(1_000) },
      ),
      /不允许的网络/,
    );
  }
  await assert.rejects(
    personalProviderRequest(true, async () => [
      { address: "8.8.8.8", family: 4 },
    ])(new URL("http://model.example/v1"), {
      method: "POST",
      signal: AbortSignal.timeout(1_000),
    }),
    /不允许的网络/,
  );
});

test("redirects never forward authorization and upstream error bodies are not exposed", async () => {
  const send = personalProviderRequest(true);
  await assert.rejects(
    send(new URL(base + "/redirect"), {
      method: "POST",
      headers: { Authorization: "Bearer fake-private-key" },
      signal: AbortSignal.timeout(3_000),
    }),
    /重定向已拒绝/,
  );
  assert.equal(redirectsFollowed, 0);
  const complete = provider({
    baseUrl: base,
    model: "fake",
    apiKey: "fake-private-key",
    request: async (_url, options) =>
      send(new URL(base + "/status-error"), options),
  });
  await assert.rejects(
    complete([], { maxTokens: 16, signal: AbortSignal.timeout(3_000) }),
    (error) => {
      assert.match((error as Error).message, /401/);
      assert.equal(
        (error as Error).message.includes("fake-upstream-secret-key"),
        false,
      );
      return true;
    },
  );
});

test("response size limits reject oversized streams", async () => {
  const response = await personalProviderRequest(true)(
    new URL(base + "/huge"),
    { signal: AbortSignal.timeout(3_000) },
  );
  await assert.rejects(response.text(), /模型响应超过允许的大小/);
});

test("abort after headers cancels reading and closes the upstream connection", async () => {
  const abort = new AbortController();
  const response = await personalProviderRequest(true)(
    new URL(base + "/hanging"),
    { signal: abort.signal },
  );
  const reading = response.text();
  abort.abort();
  await assert.rejects(reading);
  for (let count = 0; count < 20 && !interrupted; count++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(interrupted, true);
});

test("malformed streamed JSON returns a safe message without model payloads", async () => {
  await assert.rejects(
    provider({
      baseUrl: base + "/malformed",
      model: "fake",
      apiKey: "fake",
      request: personalProviderRequest(true),
    })([], { maxTokens: 16, signal: AbortSignal.timeout(3_000) }),
    (error) => {
      assert.equal((error as Error).message, "模型响应格式不正确");
      return true;
    },
  );
});
