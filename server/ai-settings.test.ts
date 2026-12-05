import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { database, migrate } from "./db.ts";
import { createApp, passwordHash, type AppOptions } from "./app.ts";
import { createAiSettings } from "./ai-settings.ts";
import type { Complete, ProviderConfig } from "./provider.ts";

const origin = "http://127.0.0.1:5173";
const encryptionKey = randomBytes(32).toString("base64");
const siteConfig = {
  baseUrl: "https://site.example/v1",
  model: "site-model",
  apiKey: "fake-site-key-do-not-reuse",
};
const db = await database(undefined, ":memory:");
const calls: Array<{ model: string; key: string; messages: any[] }> = [];
const behaviors = new Map<string, Complete>();
const factory =
  (config: ProviderConfig): Complete =>
  async (messages, options) => {
    calls.push({ model: config.model, key: config.apiKey, messages });
    const implementation = behaviors.get(config.model);
    if (implementation) return implementation(messages, options);
    await options.delta?.("回答：" + config.model);
    return { text: "回答：" + config.model, tokens: 25 };
  };
const standardOptions = {
  db,
  origin,
  dailyTokens: 1_000_000,
  worker: false,
  complete: factory(siteConfig),
  defaultProviderConfig: siteConfig,
  aiConfigEncryptionKey: encryptionKey,
  providerFactory: factory,
};
const main = await createApp(standardOptions);
// Internal provider-unit checks are deliberately separate from the retired HTTP route.
const settingsUnit = createAiSettings({
  db,
  complete: factory(siteConfig),
  defaultConfig: siteConfig,
  encryptionKey,
  dailyTokens: 1_000_000,
  providerFactory: factory,
});
async function testDraft(
  client: { id: string },
  input: unknown,
  expected = 200,
) {
  try {
    const result = await settingsUnit.test(client.id, input);
    assert.equal(expected, 200);
    return result as any;
  } catch (error: any) {
    assert.equal(error.statusCode, expected);
    return { error: error.message };
  }
}
let base = "";
const password = "fake-learner-password-123";
const storedPassword = passwordHash(password);
interface Client {
  id: string;
  cookie: string;
  csrf: string;
  base: string;
}
async function request(
  client: Client,
  method: string,
  path: string,
  body?: any,
  expected = 200,
  headers: Record<string, string> = {},
) {
  const response = await fetch(client.base + path, {
    method,
    headers: {
      origin,
      cookie: client.cookie,
      "x-csrf-token": client.csrf,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return JSON.parse(text);
}
async function learner(target = base): Promise<Client> {
  const id = randomUUID();
  await db.query("INSERT INTO users(id,username,password) VALUES($1,$2,$3)", [
    id,
    id,
    storedPassword,
  ]);
  const response = await fetch(target + "/auth/login", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: id, password }),
  });
  assert.equal(response.status, 200);
  const data: any = await response.json();
  assert.equal(data.user.role, "learner");
  return {
    id,
    base: target,
    cookie: response.headers.get("set-cookie")!.split(";")[0]!,
    csrf: data.csrf,
  };
}
const personal = (model: string, apiKey = "fake-personal-key-123456") => ({
  baseUrl: "https://personal.example/v1",
  model,
  apiKey,
});
async function row(client: Client) {
  return (
    await db.query("SELECT * FROM user_ai_settings WHERE owner=$1", [client.id])
  ).rows[0];
}
async function chat(client: Client, runner = main) {
  const conversation = await request(client, "POST", "/conversations", {
    mode: "chat",
  });
  const run = await request(
    client,
    "POST",
    `/conversations/${conversation.id}/messages`,
    { text: "解释事件循环", key: randomUUID(), action: "chat" },
  );
  await runner.processOne();
  const completed = await request(client, "GET", "/runs/" + run.id);
  assert.equal(completed.status, "succeeded", completed.error);
  const view = await request(
    client,
    "GET",
    "/conversations/" + conversation.id,
  );
  return { run: completed, text: view.messages.at(-1).text };
}
async function anotherApp(t: any, changes: Partial<AppOptions>) {
  const instance = await createApp({ ...standardOptions, ...changes });
  const address = await instance.app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => instance.app.close());
  return { ...instance, base: address + "/quiz/api/v1" };
}
before(async () => {
  base =
    (await main.app.listen({ host: "127.0.0.1", port: 0 })) + "/quiz/api/v1";
});
after(async () => {
  await main.app.close();
  await db.close();
});

test("real HTTP settings require authentication, origin and CSRF, while learners can use site defaults", async () => {
  const client = await learner();
  const status = await request(client, "GET", "/ai-settings");
  assert.deepEqual(status, {
    source: "site",
    configured: false,
    baseUrl: siteConfig.baseUrl,
    model: siteConfig.model,
    hasKey: false,
    keyHint: null,
    defaultConfigured: true,
    defaultBaseUrl: siteConfig.baseUrl,
    defaultModel: siteConfig.model,
    configurationAvailable: true,
    allowPrivateUrls: false,
    enabled: true,
    discoveryAvailable: true,
    capabilityChecksAvailable: true,
  });
  assert.equal((await request(client, "GET", "/me")).enabled, true);
  assert.equal(JSON.stringify(status).includes(siteConfig.apiKey), false);
  await request(client, "GET", "/ai-settings", undefined, 401, { cookie: "" });
  await request(client, "PUT", "/ai-settings", personal("forbidden"), 403, {
    origin: "https://foreign.example",
  });
  await request(client, "PUT", "/ai-settings", personal("forbidden"), 403, {
    "x-csrf-token": "wrong",
  });
  assert.equal(await row(client), undefined);
});

test("learner settings are encrypted, owner isolated, masked, and empty keys keep only the owner's key", async () => {
  const a = await learner(),
    b = await learner();
  const keyA = "fake-user-a-key-aaaa",
    keyB = "fake-user-b-key-bbbb";
  const saved = await request(
    a,
    "PUT",
    "/ai-settings",
    personal("model-a", keyA),
  );
  assert.equal(saved.source, "personal");
  assert.equal(saved.hasKey, true);
  assert.equal(saved.keyHint, "••••aaaa");
  assert.equal(saved.enabled, true);
  const encrypted = await row(a);
  assert.match(encrypted.api_key_cipher, /^v1:/);
  assert.equal(encrypted.api_key_cipher.includes(keyA), false);
  assert.equal(JSON.stringify(saved).includes(keyA), false);
  assert.equal((await request(b, "GET", "/ai-settings")).hasKey, false);
  await request(
    b,
    "PUT",
    "/ai-settings",
    { ...personal("no-key"), apiKey: "" },
    400,
  );
  await testDraft(b, { ...personal("no-key"), apiKey: "" }, 400);
  await request(
    a,
    "PUT",
    "/ai-settings",
    { ...personal("evil"), owner: b.id },
    400,
  );
  await request(b, "PUT", "/ai-settings", personal("model-b", keyB));
  await request(a, "PUT", "/ai-settings", {
    baseUrl: "https://another.example/v1/",
    model: "model-a-next",
    apiKey: "   ",
  });
  const changed = await row(a);
  assert.equal(changed.base_url, "https://another.example/v1");
  assert.notEqual(
    changed.api_key_cipher,
    encrypted.api_key_cipher,
    "each write uses a fresh GCM nonce",
  );
  await testDraft(a, {
    baseUrl: changed.base_url,
    model: "model-a-next",
  });
  assert.equal(calls.at(-1)!.key, keyA);
  await testDraft(b, {
    baseUrl: "https://personal.example/v1",
    model: "model-b",
  });
  assert.equal(calls.at(-1)!.key, keyB);
  const audits = (
    await db.query("SELECT detail FROM audits WHERE actor=$1", [a.id])
  ).rows;
  assert.equal(JSON.stringify(audits).includes(keyA), false);
  assert.ok(audits.some((x) => x.detail.keyChanged === false));
});

test("draft connection tests do not save, never borrow the site key, and return safe errors", async () => {
  const client = await learner();
  const draft = personal("draft-model", "fake-draft-key-secret");
  const result = await testDraft(client, draft);
  assert.equal(result.ok, true);
  assert.equal(result.model, draft.model);
  assert.equal(typeof result.latencyMs, "number");
  assert.equal(calls.at(-1)!.key, draft.apiKey);
  assert.equal(await row(client), undefined);
  assert.equal((await request(client, "GET", "/ai-settings")).source, "site");
  await testDraft(client, { ...draft, apiKey: "" }, 400);
  behaviors.set("broken-test", async () => {
    throw new Error("upstream payload fake-draft-key-secret");
  });
  const failed = await testDraft(
    client,
    { ...draft, model: "broken-test" },
    502,
  );
  assert.equal(failed.error, "连接测试失败，请检查接口地址、模型和 Key");
  assert.equal(JSON.stringify(failed).includes(draft.apiKey), false);
  assert.equal(JSON.stringify(failed).includes("upstream payload"), false);
});
test("retired HTTP connection testing returns 410 and cannot invoke an unmetered model", async () => {
  const client = await learner(),
    before = calls.length;
  const response = await request(
    client,
    "POST",
    "/ai-settings/test",
    personal("retired-draft", "synthetic-retired-key"),
    410,
  );
  assert.equal(response.code, "LEGACY_TEST_REPLACED");
  assert.equal(calls.length, before);
  assert.equal(await row(client), undefined);
});

test("connection tests have a 20 second deadline and sanitized timeout feedback", async (t) => {
  const client = await learner();
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const durations: number[] = [];
  t.mock.method(AbortSignal, "timeout", (duration: number) => {
    durations.push(duration);
    return originalTimeout(1);
  });
  behaviors.set("timeout-test", async (_messages, options) => {
    await new Promise<void>((resolve, reject) => {
      if (options.signal.aborted) reject(options.signal.reason);
      else
        options.signal.addEventListener(
          "abort",
          () => reject(options.signal.reason),
          { once: true },
        );
    });
    return { text: "unreachable", tokens: 0 };
  });
  const result = await testDraft(client, personal("timeout-test"), 502);
  assert.equal(result.error, "连接测试超时，请检查接口地址后重试");
  assert.deepEqual(durations, [20_000]);
  assert.equal(await row(client), undefined);
});

test("settings reject unsafe URL components, metadata, private addresses, invalid schemas and controls", async () => {
  const client = await learner();
  for (const baseUrl of [
    "https://user:password@example.com/v1",
    "https://example.com/v1?key=secret",
    "https://example.com/v1#secret",
    "ftp://example.com/v1",
    "http://example.com/v1",
    "http://127.0.0.1:11434/v1",
    "https://10.0.0.1/v1",
    "https://169.254.169.254/latest",
    "https://100.100.100.200/v1",
    "https://[::ffff:169.254.169.254]/v1",
    "https://localhost/v1",
    "https://metadata.google.internal/v1",
  ])
    await request(
      client,
      "PUT",
      "/ai-settings",
      { ...personal("invalid"), baseUrl },
      400,
    );
  await request(
    client,
    "PUT",
    "/ai-settings",
    { ...personal("invalid"), model: "test\nmodel" },
    400,
  );
  await request(
    client,
    "PUT",
    "/ai-settings",
    { ...personal("invalid"), apiKey: "key\ncontrol" },
    400,
  );
  await request(
    client,
    "PUT",
    "/ai-settings",
    { ...personal("invalid"), extra: true },
    400,
  );
  assert.equal(await row(client), undefined);
});

test("jobs select each run owner's personal provider and preserve accounting and site fallback", async () => {
  const a = await learner(),
    b = await learner(),
    site = await learner();
  await request(a, "PUT", "/ai-settings", personal("job-a", "fake-job-a-key"));
  await request(b, "PUT", "/ai-settings", personal("job-b", "fake-job-b-key"));
  assert.equal((await chat(a)).text, "回答：job-a");
  assert.equal((await chat(b)).text, "回答：job-b");
  assert.equal((await chat(site)).text, "回答：site-model");
  const usage = (await db.query("SELECT * FROM usage WHERE owner=$1", [a.id]))
    .rows[0];
  assert.equal(usage.consumed, 25);
  assert.equal(usage.reserved, 0);
  const restored = await request(a, "DELETE", "/ai-settings");
  assert.equal(restored.source, "site");
  assert.equal(restored.hasKey, false);
  assert.equal(await row(a), undefined);
  assert.equal((await chat(a)).text, "回答：site-model");
  assert.equal((await request(b, "GET", "/ai-settings")).model, "job-b");
});

test("generation, JSON repair and quality review keep the provider captured before settings change", async () => {
  const client = await learner();
  await request(
    client,
    "PUT",
    "/ai-settings",
    personal("captured-before", "fake-captured-old-key"),
  );
  const q = {
    kind: "oral",
    prompt: "上传合并阶段发生重复请求，服务端如何建立幂等的任务状态？",
    explanation:
      "我会先定义任务标识和状态边界，通过原子状态变化取得执行权，并保存可查询的结果。重复请求返回同一任务状态，异常恢复时校验任务版本，防止过期执行者覆盖已确认的结果。",
    knowledgePoints: ["幂等", "并发状态"],
    angle: "场景",
    rubric: {
      required: ["稳定标识", "状态校验"],
      alternatives: ["版本条件更新"],
      mistakes: ["只靠按钮禁用"],
    },
  };
  const generated = JSON.stringify({ questions: [q] });
  const before = calls.length;
  behaviors.set("captured-before", async (messages) => {
    if (messages[0]!.content.includes("JSON_FORMAT_REPAIR"))
      return { text: generated, tokens: 200 };
    if (messages[0]!.content.includes("QUALITY_REVIEW"))
      return { text: '{"reviews":[{"index":0,"issues":[]}]}', tokens: 50 };
    await request(
      client,
      "PUT",
      "/ai-settings",
      personal("changed-after-start", "fake-captured-new-key"),
    );
    return {
      text: generated.replace(',"knowledgePoints"', ' "knowledgePoints"'),
      tokens: 100,
    };
  });
  const run = await request(client, "POST", "/generations", {
    scope: "上传任务幂等",
    count: 1,
    key: randomUUID(),
  });
  await main.processOne();
  const result = await request(client, "GET", "/runs/" + run.id);
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(result.output.tokens, 350);
  assert.equal(result.output.candidates.length, 1);
  assert.deepEqual(
    calls.slice(before).map((x) => x.model),
    ["captured-before", "captured-before", "captured-before"],
  );
  assert.ok(
    calls.slice(before).every((x) => x.key === "fake-captured-old-key"),
  );
  assert.equal((await chat(client)).text, "回答：changed-after-start");
});

test("a personal provider enables AI even when the site has no default Key", async (t) => {
  const instance = await anotherApp(t, {
    complete: undefined,
    defaultProviderConfig: undefined,
  });
  const client = await learner(instance.base);
  assert.equal((await request(client, "GET", "/me")).enabled, false);
  const empty = await request(client, "GET", "/ai-settings");
  assert.equal(empty.source, "none");
  assert.equal(empty.defaultConfigured, false);
  await request(client, "PUT", "/ai-settings", personal("personal-only"));
  assert.equal((await request(client, "GET", "/me")).enabled, true);
  assert.equal((await chat(client, instance)).text, "回答：personal-only");
  const cleared = await request(client, "DELETE", "/ai-settings");
  assert.equal(cleared.source, "none");
  assert.equal(cleared.enabled, false);
});

test("missing encryption configuration leaves site defaults usable and reports a safe setup message", async (t) => {
  const instance = await anotherApp(t, { aiConfigEncryptionKey: undefined });
  const client = await learner(instance.base);
  const status = await request(client, "GET", "/ai-settings");
  assert.equal(status.configurationAvailable, false);
  assert.equal(status.enabled, true);
  assert.match(status.message, /AI_CONFIG_ENCRYPTION_KEY/);
  const failed = await request(
    client,
    "PUT",
    "/ai-settings",
    personal("unavailable"),
    503,
  );
  assert.match(failed.error, /AI_CONFIG_ENCRYPTION_KEY/);
  assert.equal((await chat(client, instance)).text, "回答：site-model");
  assert.equal(
    (await request(client, "DELETE", "/ai-settings")).source,
    "site",
  );
});

test("GCM owner binding and the stable encryption key prevent silent reuse or fallback of unreadable keys", async () => {
  const a = await learner(),
    b = await learner();
  await request(
    a,
    "PUT",
    "/ai-settings",
    personal("aad-a", "fake-owner-a-key"),
  );
  await request(
    b,
    "PUT",
    "/ai-settings",
    personal("aad-b", "fake-owner-b-key"),
  );
  await db.query(
    "UPDATE user_ai_settings SET api_key_cipher=$1 WHERE owner=$2",
    [(await row(a)).api_key_cipher, b.id],
  );
  const failed = await request(b, "GET", "/ai-settings");
  assert.equal(failed.source, "personal");
  assert.equal(failed.enabled, false);
  assert.match(failed.message, /密钥无法读取/);
  assert.equal((await request(b, "GET", "/me")).enabled, false);
  await testDraft(b, { ...personal("aad-b"), apiKey: "" }, 503);
  await request(
    b,
    "PUT",
    "/ai-settings",
    personal("aad-recovered", "fake-new-owner-b-key"),
  );
  assert.equal((await request(b, "GET", "/ai-settings")).enabled, true);
  const wrongKey = createAiSettings({
    db,
    complete: factory(siteConfig),
    encryptionKey: randomBytes(32).toString("base64"),
    dailyTokens: 1_000_000,
    providerFactory: factory,
  });
  const wrong = await wrongKey.status(a.id);
  assert.equal(wrong.enabled, false);
  assert.equal(wrong.source, "personal");
  assert.match(wrong.message!, /密钥无法读取/);
  const absentKey = createAiSettings({
    db,
    complete: factory(siteConfig),
    encryptionKey: "not-a-valid-key",
    dailyTokens: 1_000_000,
    providerFactory: factory,
  });
  assert.equal((await absentKey.status(a.id)).configurationAvailable, false);
  assert.equal((await absentKey.status(a.id)).enabled, false);
  assert.equal((await absentKey.clear(a.id)).source, "site");
});

test("concurrent saves keep the new key and schema migration preserves existing questions and encrypted settings", async () => {
  const client = await learner();
  await request(
    client,
    "PUT",
    "/ai-settings",
    personal("concurrent-before", "fake-concurrent-old-key"),
  );
  await Promise.all([
    request(
      client,
      "PUT",
      "/ai-settings",
      personal("concurrent-new-key", "fake-concurrent-new-key"),
    ),
    request(client, "PUT", "/ai-settings", {
      ...personal("concurrent-retain"),
      apiKey: "",
    }),
  ]);
  const saved = await row(client);
  await testDraft(client, {
    baseUrl: saved.base_url,
    model: saved.model,
  });
  assert.equal(calls.at(-1)!.key, "fake-concurrent-new-key");
  const previousRelease = (
    await db.query("SELECT bank FROM releases ORDER BY id DESC LIMIT 1")
  ).rows[0];
  await migrate(db);
  assert.deepEqual(
    (await db.query("SELECT bank FROM releases ORDER BY id DESC LIMIT 1"))
      .rows[0],
    previousRelease,
  );
  assert.equal((await row(client)).api_key_cipher, saved.api_key_cipher);
});
