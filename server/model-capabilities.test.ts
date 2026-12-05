import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { database, migrate } from "./db.ts";
import { createApp, passwordHash } from "./app.ts";
import { createAiSettings } from "./ai-settings.ts";
import type { Complete } from "./provider.ts";
const db = await database(undefined, ":memory:");
await migrate(db);
after(() => db.close());
const origin = "http://127.0.0.1:5173",
  fingerprintKey = randomBytes(32).toString("base64");
const password = "synthetic-capability-password",
  hashed = passwordHash(password);
const site = {
  baseUrl: "https://fixture.invalid/v1",
  model: "fixture-model",
  apiKey: "fixture-not-a-secret",
};
const question = {
  kind: "oral",
  prompt: "浏览器事件循环如何处理微任务队列？",
  explanation:
    "同步代码执行完成以后，浏览器会执行微任务检查点，依次处理微任务队列中的任务。其后才能继续选择下一轮任务，渲染时机则由浏览器决定。",
  knowledgePoints: ["事件循环"],
  angle: "机制",
  rubric: {
    required: ["同步栈清空", "微任务检查点"],
    alternatives: [],
    mistakes: [],
  },
};
async function fixture(t: any) {
  let calls = 0;
  let behavior: Complete | undefined;
  const complete: Complete = async (messages, options) => {
    calls++;
    if (behavior) return behavior(messages, options);
    options.observeStream?.({
      chunks: 3,
      arrivalGroups: 3,
      firstDeltaMs: 10,
      lastDeltaMs: 120,
    });
    return {
      text: options.structured ? JSON.stringify(question) : "合成模型回复",
      tokens: 50,
    };
  };
  const runtime = await createApp({
    db,
    origin,
    worker: false,
    dailyTokens: 1_000_000,
    complete,
    defaultProviderConfig: site,
    providerFactory: () => complete,
    aiConfigEncryptionKey: fingerprintKey,
  });
  t.after(() => runtime.app.close());
  async function client() {
    const owner = randomUUID();
    await db.query("INSERT INTO users(id,username,password) VALUES($1,$1,$2)", [
      owner,
      hashed,
    ]);
    const response = await runtime.app.inject({
      method: "POST",
      url: "/quiz/api/v1/auth/login",
      headers: { origin },
      payload: { username: owner, password },
    });
    assert.equal(response.statusCode, 200, response.body);
    const me = response.json();
    return {
      owner,
      cookie: String(response.headers["set-cookie"]).split(";")[0]!,
      csrf: me.csrf,
    };
  }
  async function request(
    user: Awaited<ReturnType<typeof client>>,
    method: string,
    path: string,
    body?: any,
    status = 200,
  ) {
    const response = await runtime.app.inject({
      method: method as any,
      url: "/quiz/api/v1" + path,
      headers: { origin, cookie: user.cookie, "x-csrf-token": user.csrf },
      payload: body,
    });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  return {
    client,
    request,
    runtime,
    get calls() {
      return calls;
    },
    set behavior(value: Complete) {
      behavior = value;
    },
  };
}
test("capability reads are free; paid checks are independently budgeted, idempotent and owner scoped", async (t) => {
  const f = await fixture(t),
    a = await f.client(),
    b = await f.client();
  const initial = await f.request(a, "GET", "/ai-settings/capabilities");
  assert.equal(f.calls, 0);
  assert.equal(initial.checks.length, 3);
  assert.ok(initial.checks.every((c: any) => c.result.status === "unverified"));
  const body = { key: randomUUID(), fingerprint: initial.fingerprint };
  const first = await f.request(
    a,
    "POST",
    "/ai-settings/capabilities/chat",
    body,
  );
  const duplicate = await f.request(
    a,
    "POST",
    "/ai-settings/capabilities/chat",
    body,
  );
  assert.equal(first.id, duplicate.id);
  assert.equal(f.calls, 0);
  assert.equal(
    (await db.query("SELECT reserved FROM usage WHERE owner=$1", [a.owner]))
      .rows[0].reserved,
    4000,
  );
  await f.request(a, "POST", "/ai-settings/capabilities/stream", body, 409);
  assert.ok(
    (await f.request(b, "GET", "/ai-settings/capabilities")).checks.every(
      (c: any) => c.run === null,
    ),
  );
  await f.runtime.processOne();
  assert.equal(f.calls, 1);
  const status = await f.request(a, "GET", "/ai-settings/capabilities");
  assert.equal(
    status.checks.find((c: any) => c.kind === "chat").result.status,
    "verified",
  );
  assert.ok(
    status.checks
      .filter((c: any) => c.kind !== "chat")
      .every((c: any) => c.result.status === "unverified"),
  );
  assert.equal(
    (await db.query("SELECT reserved FROM usage WHERE owner=$1", [a.owner]))
      .rows[0].reserved,
    0,
  );
});
test("all three checks execute once, validate actual question schema and invalidate after config changes", async (t) => {
  const f = await fixture(t),
    a = await f.client();
  let status = await f.request(a, "GET", "/ai-settings/capabilities");
  for (const kind of ["chat", "stream", "structured"]) {
    await f.request(a, "POST", "/ai-settings/capabilities/" + kind, {
      key: randomUUID(),
      fingerprint: status.fingerprint,
    });
    await f.runtime.processOne();
  }
  status = await f.request(a, "GET", "/ai-settings/capabilities");
  assert.equal(f.calls, 3);
  assert.ok(
    status.checks.every(
      (c: any) => c.result.status === "verified" && c.result.checkedAt,
    ),
  );
  await f.request(a, "PUT", "/ai-settings", {
    ...site,
    model: "new-fixture-model",
    apiKey: "new-fixture-only",
  });
  const changed = await f.request(a, "GET", "/ai-settings/capabilities");
  assert.notEqual(changed.fingerprint, status.fingerprint);
  assert.ok(changed.checks.every((c: any) => c.result.status === "unverified"));
  assert.equal(f.calls, 3);
  await f.request(
    a,
    "POST",
    "/ai-settings/capabilities/chat",
    { key: randomUUID(), fingerprint: status.fingerprint },
    409,
  );
});
test("unknown outcomes never auto retry; another paid attempt requires explicit acknowledgement", async (t) => {
  const f = await fixture(t),
    a = await f.client();
  f.behavior = async () => {
    throw new Error("synthetic interruption");
  };
  const initial = await f.request(a, "GET", "/ai-settings/capabilities");
  await f.request(a, "POST", "/ai-settings/capabilities/chat", {
    key: randomUUID(),
    fingerprint: initial.fingerprint,
  });
  await f.runtime.processOne();
  assert.equal(f.calls, 1);
  const status = await f.request(a, "GET", "/ai-settings/capabilities");
  assert.equal(status.checks[0].run.status, "outcome_unknown");
  assert.equal(status.checks[0].result.status, "unverified");
  await f.request(
    a,
    "POST",
    "/ai-settings/capabilities/chat",
    { key: randomUUID(), fingerprint: initial.fingerprint },
    409,
  );
  await f.runtime.processOne();
  assert.equal(f.calls, 1);
  const acknowledged = await f.request(
    a,
    "POST",
    "/ai-settings/capabilities/chat",
    {
      key: randomUUID(),
      fingerprint: initial.fingerprint,
      acknowledgeUnknown: true,
    },
  );
  await f.request(a, "POST", "/runs/" + acknowledged.id + "/cancel");
  assert.equal(f.calls, 1);
});
test("queued checks with changed configuration fail before provider invocation", async (t) => {
  const f = await fixture(t),
    a = await f.client();
  const initial = await f.request(a, "GET", "/ai-settings/capabilities");
  const run = await f.request(a, "POST", "/ai-settings/capabilities/chat", {
    key: randomUUID(),
    fingerprint: initial.fingerprint,
  });
  await f.request(a, "PUT", "/ai-settings", {
    ...site,
    model: "later-config",
    apiKey: "later-synthetic-only",
  });
  await f.runtime.processOne();
  assert.equal(f.calls, 0);
  assert.equal((await f.request(a, "GET", "/runs/" + run.id)).status, "failed");
});
test("model discovery uses the selected configuration, caches by owner and falls back to manual input", async (t) => {
  let modelCalls = 0;
  const upstream = createServer((req, res) => {
    modelCalls++;
    if (req.url !== "/v1/models") {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    assert.equal(req.headers.authorization, "Bearer synthetic-model-list-key");
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: [
          { id: "beta" },
          { id: "alpha" },
          { id: "alpha" },
          { id: "bad\nname" },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve),
  );
  t.after(
    () => new Promise<void>((resolve) => upstream.close(() => resolve())),
  );
  const address = upstream.address() as { port: number };
  const owner = randomUUID();
  await db.query("INSERT INTO users(id,username,password) VALUES($1,$1,$2)", [
    owner,
    hashed,
  ]);
  const settings = createAiSettings({
    db,
    encryptionKey: fingerprintKey,
    dailyTokens: 10000,
    allowPrivateUrls: true,
  });
  const draft = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: "alpha",
    apiKey: "synthetic-model-list-key",
  };
  assert.deepEqual((await settings.models(owner, draft)).items, [
    "alpha",
    "beta",
  ]);
  assert.equal((await settings.models(owner, draft)).cached, true);
  assert.equal(modelCalls, 1);
  const blocked = createAiSettings({
    db,
    encryptionKey: fingerprintKey,
    dailyTokens: 10000,
  });
  await assert.rejects(() => blocked.models(owner, draft), /HTTPS|范围/);
  assert.equal(modelCalls, 1);
  await assert.rejects(
    () =>
      settings.models(owner, {
        ...draft,
        baseUrl: `http://127.0.0.1:${address.port}/missing`,
      }),
    /手动填写/,
  );
});
