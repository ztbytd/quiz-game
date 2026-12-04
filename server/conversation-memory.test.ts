import { test, after } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { database } from "./db.ts";
import { createApp, passwordHash } from "./app.ts";
import type { Complete } from "./provider.ts";
import {
  memorySections,
  type MemorySummary,
} from "../packages/contracts/memory.ts";

const db = await database(undefined, ":memory:");
const origin = "http://127.0.0.1:5173";
const password = "synthetic-memory-password";
const storedPassword = passwordHash(password);
const encryptionKey = randomBytes(32).toString("base64");
after(async () => db.close());
const empty = (): MemorySummary =>
  Object.fromEntries(
    memorySections.map((section) => [section, []]),
  ) as unknown as MemorySummary;
function summaryFor(messages: Array<{ role: string; content: string }>) {
  const data = JSON.parse(messages[1]!.content);
  const summary =
    data.previous && typeof data.previous === "object"
      ? data.previous
      : empty();
  const user = data.messages.find((row: any) => row.role === "user");
  if (!summary.facts.length && user)
    summary.facts = [
      {
        text: user.text.slice(0, 120),
        sources: [{ messageId: user.id, quote: user.text.slice(0, 120) }],
      },
    ];
  return summary;
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function fixture(t: TestContext, contextInputByteLimit = 49152) {
  const calls: Array<{ messages: any[]; options: any; model: string }> = [];
  let behavior: Complete | undefined;
  const factory =
    (config: { model: string }): Complete =>
    async (messages, options) => {
      calls.push({
        messages: structuredClone(messages),
        options,
        model: config.model,
      });
      if (behavior) return behavior(messages, options);
      if (options.structured)
        return { text: JSON.stringify(summaryFor(messages)), tokens: 70 };
      await options.delta?.("合成回答");
      return { text: "合成回答", tokens: 35 };
    };
  const config = {
    model: "synthetic-model",
    apiKey: "fixture-not-a-secret",
    baseUrl: "https://fixture.example/v1",
  };
  const runtime = await createApp({
    db,
    origin,
    worker: false,
    dailyTokens: 10_000_000,
    complete: factory(config),
    defaultProviderConfig: config,
    providerFactory: factory,
    aiConfigEncryptionKey: encryptionKey,
    contextInputByteLimit,
  });
  const base =
    (await runtime.app.listen({ host: "127.0.0.1", port: 0 })) + "/quiz/api/v1";
  t.after(async () => runtime.app.close());
  type Client = { id: string; cookie: string; csrf: string };
  async function client(): Promise<Client> {
    const id = randomUUID();
    await db.query("INSERT INTO users(id,username,password) VALUES($1,$1,$2)", [
      id,
      storedPassword,
    ]);
    const response = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username: id, password }),
    });
    assert.equal(response.status, 200);
    const data: any = await response.json();
    assert.equal(data.capabilities.conversationMemory, 1);
    return {
      id,
      cookie: response.headers.get("set-cookie")!.split(";")[0]!,
      csrf: data.csrf,
    };
  }
  async function request(
    owner: Client,
    method: string,
    path: string,
    body?: any,
    expected = 200,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(base + path, {
      method,
      headers: {
        origin,
        cookie: owner.cookie,
        "x-csrf-token": owner.csrf,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, expected, text);
    return JSON.parse(text);
  }
  async function conversation(owner: Client, mode = "chat") {
    return (await request(owner, "POST", "/conversations", { mode }))
      .id as string;
  }
  async function seed(
    conversation: string,
    count: number,
    text: (i: number) => string = (i) => "合成消息" + i,
  ) {
    const result: any[] = [];
    for (let i = 0; i < count; i++) {
      const row = (
        await db.query(
          "INSERT INTO messages(id,conversation_id,role,text) VALUES($1,$2,$3,$4) RETURNING id,role,text,sequence::text AS sequence",
          [randomUUID(), conversation, i % 2 ? "assistant" : "user", text(i)],
        )
      ).rows[0];
      result.push(row);
    }
    return result;
  }
  async function build(owner: Client, conversation: string, version = 0) {
    const estimate = await request(
      owner,
      "POST",
      `/conversations/${conversation}/memory/estimate`,
      { version },
    );
    const body = { key: randomUUID(), estimateId: estimate.id, version };
    const run = await request(
      owner,
      "POST",
      `/conversations/${conversation}/memory/build`,
      body,
    );
    return { estimate, run, body };
  }
  const run = (owner: Client, id: string) =>
    request(owner, "GET", "/runs/" + id);
  const memory = (owner: Client, conversation: string) =>
    request(owner, "GET", `/conversations/${conversation}/memory`);
  const chat = (
    owner: Client,
    conversation: string,
    text: string,
    expected = 200,
  ) =>
    request(
      owner,
      "POST",
      `/conversations/${conversation}/messages`,
      { key: randomUUID(), action: "chat", text },
      expected,
    );
  return {
    ...runtime,
    client,
    request,
    conversation,
    seed,
    build,
    run,
    memory,
    chat,
    calls,
    behavior: (next: Complete | undefined) => {
      behavior = next;
    },
  };
}

test("numeric sequence ordering crosses 9/10 and 99/100; estimates and context cover all 104 messages", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  const rows = await f.seed(conversation, 104);
  assert.deepEqual(
    rows
      .filter((row) => ["9", "10", "99", "100"].includes(row.sequence))
      .map((row) => row.sequence),
    ["9", "10", "99", "100"],
  );
  const { estimate, run } = await f.build(user, conversation);
  assert.equal(estimate.coveredMessageCount, 104);
  assert.equal(estimate.coveredThrough, rows.at(-1)!.sequence);
  assert.equal(estimate.requestedThrough, rows.at(-1)!.sequence);
  await f.processOne();
  assert.equal((await f.run(user, run.id)).status, "succeeded");
  const supplied = JSON.parse(f.calls[0]!.messages[1]!.content).messages;
  assert.deepEqual(
    supplied.map((row: any) => row.id),
    rows.map((row) => row.id),
  );
  await f.request(user, "PUT", `/conversations/${conversation}/memory`, {
    version: 1,
    enabled: false,
  });
  const next = await f.chat(user, conversation, "检查历史顺序");
  await f.processOne();
  assert.deepEqual(
    (await f.run(user, next.id)).output.contextNotice.includedMessageIds,
    rows.map((row) => row.id),
  );
  assert.deepEqual(
    f.calls[1]!.messages.slice(1, -1).map((row) => row.content),
    rows.map((row) => row.text),
  );
});

test("memory CRUD and estimate are free, owner isolated, CSRF protected, versioned and tombstoned", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    other = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 2);
  const status = await f.memory(user, conversation);
  assert.equal(status.version, 0);
  assert.equal(status.summary, null);
  assert.equal(status.coveredMessageCount, 0);
  assert.equal(
    (await f.request(user, "GET", "/me")).capabilities.conversationMemory,
    1,
  );
  for (const [method, suffix, body] of [
    ["GET", "", undefined],
    ["PUT", "", { version: 0, enabled: false }],
    ["DELETE", "", { version: 0 }],
    ["POST", "/estimate", { version: 0 }],
    [
      "POST",
      "/build",
      { key: randomUUID(), estimateId: "not-owned", version: 0 },
    ],
  ] as const)
    await f.request(
      other,
      method,
      `/conversations/${conversation}/memory${suffix}`,
      body,
      404,
    );
  await f.request(
    user,
    "PUT",
    `/conversations/${conversation}/memory`,
    { version: 0, enabled: false },
    403,
    { "x-csrf-token": "wrong" },
  );
  const first = await f.request(
    user,
    "PUT",
    `/conversations/${conversation}/memory`,
    { version: 0, fixedBackground: "使用 Vue 3，预算有限" },
  );
  assert.equal(first.version, 1);
  const estimate = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 1 },
  );
  assert.equal(f.calls.length, 0);
  assert.equal(
    (
      await f.request(
        user,
        "PUT",
        `/conversations/${conversation}/memory`,
        { version: 0, enabled: false },
        409,
      )
    ).code,
    "MEMORY_VERSION_CONFLICT",
  );
  const cleared = await f.request(
    user,
    "DELETE",
    `/conversations/${conversation}/memory`,
    { version: 1 },
  );
  assert.equal(cleared.version, 2);
  assert.equal(cleared.fixedBackground, "");
  assert.equal(cleared.summary, null);
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        { key: randomUUID(), estimateId: estimate.id, version: 1 },
        409,
      )
    ).code,
    "ESTIMATE_EXPIRED",
  );
  await f.request(
    user,
    "DELETE",
    `/conversations/${conversation}/memory`,
    { version: 0 },
    409,
  );
  assert.equal(
    (
      await db.query(
        "SELECT * FROM conversation_memory_revisions WHERE conversation_id=$1",
        [conversation],
      )
    ).rows.length,
    0,
  );
  assert.equal(f.calls.length, 0);
});

test("build is idempotent, preserves chat messages and publishes version, sources and progress atomically", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user),
    rows = await f.seed(conversation, 6);
  const { estimate, run, body } = await f.build(user, conversation);
  assert.equal(run.kind, "memory");
  assert.equal(run.status, "queued");
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        body,
      )
    ).id,
    run.id,
  );
  await f.chat(user, conversation, "不允许与整理并发", 409);
  await f.processOne();
  const done = await f.run(user, run.id),
    memory = await f.memory(user, conversation);
  assert.equal(done.status, "succeeded");
  assert.equal(done.output.memory.version, 1);
  assert.equal(done.output.memoryPromptVersion, run.input.memoryPromptVersion);
  assert.equal(
    (
      await db.query(
        "SELECT memory->>'promptVersion' AS version FROM conversation_memory_revisions WHERE conversation_id=$1 AND version=1",
        [conversation],
      )
    ).rows[0].version,
    run.input.memoryPromptVersion,
  );
  assert.deepEqual(done.output.memoryProgress, {
    completedCalls: estimate.callCount,
    totalCalls: estimate.callCount,
  });
  assert.equal(memory.coveredMessageCount, 6);
  assert.equal(memory.coveredThroughMessageId, rows[5]!.id);
  assert.equal(memory.summaryOrigin, "model");
  assert.equal(memory.latestRun.id, run.id);
  assert.equal(
    (await f.request(user, "GET", `/conversations/${conversation}`)).messages
      .length,
    6,
  );
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.options.maxTokens, 1200);
  assert.equal(f.calls[0]!.options.structured, true);
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        body,
      )
    ).id,
    run.id,
  );
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/estimate`,
        { version: 1 },
        409,
      )
    ).code,
    "MEMORY_NOTHING_TO_BUILD",
  );
  const usage = await f.request(user, "GET", "/usage");
  assert.equal(usage.reserved, 0);
  assert.equal(usage.consumed, 70);
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        { ...body, estimateId: "different" },
        409,
      )
    ).code,
    "MEMORY_REQUEST_CONFLICT",
  );
});

test("two-call plan freezes prefix, budgets 96 KiB and 1200 output tokens per call, then later extends coverage", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  const rows = await f.seed(
    conversation,
    80,
    (i) => "message" + i + "x".repeat(1700),
  );
  const { estimate, run } = await f.build(user, conversation);
  assert.equal(estimate.callCount, 2);
  assert.equal(estimate.maxCalls, 2);
  assert.equal(estimate.maxOutputTokens, 1200);
  assert.ok(estimate.inputBytes <= 96 * 1024);
  assert.ok(estimate.estimatedTokens > estimate.inputBytes + 2400);
  assert.ok(!estimate.complete && estimate.remainingMessageCount > 0);
  const later = await f.seed(conversation, 2, (i) => "later" + i);
  await f.processOne();
  const result = await f.run(user, run.id);
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(f.calls.length, 2);
  assert.ok(
    f.calls.every(
      (call) =>
        call.options.maxTokens === 1200 &&
        Buffer.byteLength(JSON.stringify(call.messages)) <= 49152,
    ),
  );
  assert.equal(
    (await f.memory(user, conversation)).coveredThrough,
    estimate.coveredThrough,
  );
  const supplied = f.calls.flatMap(
    (call) => JSON.parse(call.messages[1]!.content).messages,
  );
  assert.equal(supplied.length, estimate.coveredMessageCount);
  assert.deepEqual(
    supplied.map((row) => row.id),
    rows.slice(0, supplied.length).map((row) => row.id),
  );
  assert.ok(
    !supplied.some((row) => later.some((message) => message.id === row.id)),
  );
  const next = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 1 },
  );
  assert.ok(BigInt(next.coveredThrough) > BigInt(estimate.coveredThrough));
});

test("oversized single turn and oversized current question fail before enqueue or provider call", async (t) => {
  const f = await fixture(t, 4096),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 2, () => "x".repeat(8000));
  const rejected = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 0 },
    400,
  );
  assert.equal(rejected.code, "MEMORY_RANGE_TOO_LARGE");
  const chat = await f.chat(user, conversation, "x".repeat(8000), 400);
  assert.equal(chat.code, "CONTEXT_TOO_LARGE");
  assert.equal((await f.request(user, "GET", "/runs")).items.length, 0);
  assert.equal(f.calls.length, 0);
});

test("invalid JSON never triggers repair and leaves previous memory untouched", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 4);
  await f.request(user, "PUT", `/conversations/${conversation}/memory`, {
    version: 0,
    fixedBackground: "保留此背景",
  });
  const { run } = await f.build(user, conversation, 1);
  f.behavior(async () => ({ text: "{broken", tokens: 21 }));
  await f.processOne();
  const failed = await f.run(user, run.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.output.errorCode, "MEMORY_INVALID_SUMMARY");
  assert.equal(f.calls.length, 1);
  const memory = await f.memory(user, conversation);
  assert.equal(memory.version, 1);
  assert.equal(memory.fixedBackground, "保留此背景");
  assert.equal(memory.summary, null);
  assert.equal((await f.request(user, "GET", "/usage")).consumed, 21);
});

test("model output cannot cite foreign IDs, fabricated quotes, assistant claims, or inferred user facts", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    other = await f.client();
  const foreignConversation = await f.conversation(other),
    foreign = await f.seed(foreignConversation, 2);
  const invalid = [
    (rows: any[]) => ({
      text: "合成消息0",
      sources: [{ messageId: foreign[0]!.id, quote: "合成消息0" }],
    }),
    (rows: any[]) => ({
      text: "凭空内容",
      sources: [{ messageId: rows[0]!.id, quote: "凭空内容" }],
    }),
    (rows: any[]) => ({
      text: rows[1]!.text,
      sources: [{ messageId: rows[1]!.id, quote: rows[1]!.text }],
    }),
    (rows: any[]) => ({
      text: "用户已经精通支付",
      sources: [{ messageId: rows[0]!.id, quote: rows[0]!.text }],
    }),
    (_rows: any[]) => ({ text: "无来源", sources: [] }),
  ];
  for (const item of invalid) {
    const conversation = await f.conversation(user),
      rows = await f.seed(conversation, 2),
      { run } = await f.build(user, conversation);
    f.behavior(async () => ({
      text: JSON.stringify({ ...empty(), facts: [item(rows)] }),
      tokens: 19,
    }));
    await f.processOne();
    const failed = await f.run(user, run.id);
    assert.equal(failed.status, "failed");
    assert.match(failed.output.errorCode, /^MEMORY_INVALID_(SOURCE|FACT)$/);
    assert.equal((await f.memory(user, conversation)).summary, null);
  }
  assert.equal(f.calls.length, invalid.length);
});

test("assumptions remain separate and manual summary edits preserve validated sources and version", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user),
    rows = await f.seed(conversation, 2);
  f.behavior(async () => ({
    text: JSON.stringify({
      ...empty(),
      assumptions: [
        {
          text: "可能需要缓存，尚待验证",
          sources: [{ messageId: rows[1]!.id, quote: rows[1]!.text }],
        },
      ],
    }),
    tokens: 20,
  }));
  const { run } = await f.build(user, conversation);
  await f.processOne();
  assert.equal((await f.run(user, run.id)).status, "succeeded");
  const summary = (await f.memory(user, conversation)).summary;
  assert.deepEqual(summary.facts, []);
  summary.assumptions[0].text = "用户手动修订，仍待验证";
  const changed = await f.request(
    user,
    "PUT",
    `/conversations/${conversation}/memory`,
    { version: 1, summary },
  );
  assert.equal(changed.version, 2);
  assert.equal(changed.summaryOrigin, "user");
  summary.assumptions[0].sources[0].quote = "并非原文";
  assert.equal(
    (
      await f.request(
        user,
        "PUT",
        `/conversations/${conversation}/memory`,
        { version: 2, summary },
        400,
      )
    ).code,
    "MEMORY_INVALID_SOURCE",
  );
});

test("editing, disabling, or clearing during a paid call invalidates publication and prevents a second call", async (t) => {
  const f = await fixture(t),
    user = await f.client();
  for (const action of ["edit", "disable", "clear"]) {
    const conversation = await f.conversation(user);
    await f.seed(conversation, 50, (i) => "line" + i + "x".repeat(1800));
    const { estimate, run } = await f.build(user, conversation);
    assert.equal(estimate.callCount, 2);
    const entered = deferred(),
      release = deferred();
    f.behavior(async (messages) => {
      entered.resolve();
      await release.promise;
      return { text: JSON.stringify(summaryFor(messages)), tokens: 40 };
    });
    const processing = f.processOne();
    await entered.promise;
    if (action === "clear")
      await f.request(user, "DELETE", `/conversations/${conversation}/memory`, {
        version: 0,
      });
    else
      await f.request(user, "PUT", `/conversations/${conversation}/memory`, {
        version: 0,
        ...(action === "edit"
          ? { fixedBackground: "已编辑" }
          : { enabled: false }),
      });
    release.resolve();
    await processing;
    const failed = await f.run(user, run.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.output.errorCode, "MEMORY_VERSION_CONFLICT");
    const memory = await f.memory(user, conversation);
    assert.equal(memory.version, 1);
    assert.equal(memory.summary, null);
  }
  assert.equal(f.calls.length, 3);
});

test("queued cancel releases reservation and running cancel fences a late response", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 4);
  const queued = await f.build(user, conversation);
  await f.request(user, "POST", `/runs/${queued.run.id}/cancel`, {});
  await f.processOne();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request(user, "GET", "/usage")).reserved, 0);
  const active = await f.build(user, conversation),
    entered = deferred(),
    release = deferred();
  f.behavior(async (messages) => {
    entered.resolve();
    await release.promise;
    return { text: JSON.stringify(summaryFor(messages)), tokens: 25 };
  });
  const processing = f.processOne();
  await entered.promise;
  const canceled = await f.request(
    user,
    "POST",
    `/runs/${active.run.id}/cancel`,
    {},
  );
  assert.equal(canceled.status, "canceled");
  release.resolve();
  await processing;
  assert.equal((await f.run(user, active.run.id)).status, "canceled");
  assert.equal((await f.memory(user, conversation)).version, 0);
  const usage = await f.request(user, "GET", "/usage");
  assert.equal(usage.reserved, 0);
  assert.equal(usage.consumed, active.estimate.estimatedTokens);
});

test("estimate expires, source mutation and provider changes invalidate without model calls", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user),
    rows = await f.seed(conversation, 4);
  let estimate = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 0 },
  );
  await db.query(
    "UPDATE conversation_memory_estimates SET expires_at=now()-interval '1 minute' WHERE id=$1",
    [estimate.id],
  );
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        { key: randomUUID(), version: 0, estimateId: estimate.id },
        409,
      )
    ).code,
    "ESTIMATE_EXPIRED",
  );
  estimate = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 0 },
  );
  await db.query("UPDATE messages SET text='changed' WHERE id=$1", [
    rows[0]!.id,
  ]);
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        { key: randomUUID(), version: 0, estimateId: estimate.id },
        409,
      )
    ).code,
    "MEMORY_SOURCE_CHANGED",
  );
  estimate = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 0 },
  );
  await f.request(user, "PUT", "/ai-settings", {
    baseUrl: "https://fixture.example/v1",
    model: "changed-model",
    apiKey: "fixture-second-secret",
  });
  assert.equal(
    (
      await f.request(
        user,
        "POST",
        `/conversations/${conversation}/memory/build`,
        { key: randomUUID(), version: 0, estimateId: estimate.id },
        409,
      )
    ).code,
    "PROVIDER_CHANGED",
  );
  assert.equal(f.calls.length, 0);
  const queued = await f.build(user, conversation);
  await f.request(user, "PUT", "/ai-settings", {
    baseUrl: "https://fixture.example/v1",
    model: "third-model",
  });
  await f.processOne();
  assert.equal(
    (await f.run(user, queued.run.id)).output.errorCode,
    "PROVIDER_CHANGED",
  );
  assert.equal(f.calls.length, 0);
});

test("upstream unknown outcome retains reservation and is never automatically retried", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 2);
  const { estimate, run } = await f.build(user, conversation);
  f.behavior(async () => {
    throw new Error("synthetic transport interruption");
  });
  await f.processOne();
  const failed = await f.run(user, run.id);
  assert.equal(failed.status, "outcome_unknown");
  await f.processOne();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.memory(user, conversation)).summary, null);
  const usage = await f.request(user, "GET", "/usage");
  assert.equal(usage.reserved, 0);
  assert.equal(usage.consumed, estimate.estimatedTokens);
});

test("normal chat uses full messages beyond 2000 characters, fixed background and memory, with current question once", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  const previousCode = "已整理轮次的完整代码" + "y".repeat(3200) + "保留末尾";
  const rows = await f.seed(conversation, 4, (i) =>
    i === 0 ? "用户使用Vue3" : i === 3 ? previousCode : "早期消息" + i,
  );
  const { run: memoryRun } = await f.build(user, conversation);
  await f.processOne();
  assert.equal((await f.run(user, memoryRun.id)).status, "succeeded");
  await f.request(user, "PUT", `/conversations/${conversation}/memory`, {
    version: 1,
    fixedBackground: "单机部署，不使用Redis",
  });
  const long = "完整代码" + "x".repeat(3500) + "结尾标记";
  const latest = await f.seed(conversation, 2, (i) =>
    i ? "针对代码的回应" : long,
  );
  const queued = await f.chat(user, conversation, "这次唯一问题");
  await f.processOne();
  const done = await f.run(user, queued.id);
  assert.equal(done.status, "succeeded");
  const payload = f.calls.at(-1)!.messages;
  assert.ok(payload.some((row) => row.content === long));
  assert.ok(payload.some((row) => row.content === previousCode));
  assert.ok(
    payload.some(
      (row) =>
        row.content.includes("单机部署，不使用Redis") &&
        row.content.includes("用户使用Vue3"),
    ),
  );
  assert.equal(
    payload.filter((row) => row.content === "这次唯一问题").length,
    1,
  );
  assert.equal(done.output.contextNotice.usedMemory, true);
  assert.equal(done.output.contextNotice.memoryVersion, 2);
  assert.deepEqual(
    done.output.contextNotice.includedMessageIds,
    [...rows, ...latest].map((row) => row.id),
  );
  assert.equal(
    done.output.contextNotice.memoryCoveredThrough,
    rows.at(-1)!.sequence,
  );
  assert.equal(f.calls.length, 2);
  await f.request(user, "PUT", `/conversations/${conversation}/memory`, {
    version: 2,
    enabled: false,
  });
  const disabled = await f.chat(user, conversation, "停用后的问题");
  await f.processOne();
  assert.equal(
    (await f.run(user, disabled.id)).output.contextNotice.usedMemory,
    false,
  );
  assert.ok(
    !f.calls
      .at(-1)!
      .messages.some((row) => row.content.includes("单机部署，不使用Redis")),
  );
});

test("bounded context drops leading half turns and reports an oversized latest full turn explicitly", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user),
    rows = await f.seed(conversation, 201);
  const queued = await f.chat(user, conversation, "窗口测试");
  await f.processOne();
  const notice = (await f.run(user, queued.id)).output.contextNotice;
  assert.deepEqual(
    notice.includedMessageIds,
    rows.slice(2).map((row) => row.id),
  );
  assert.equal(notice.omittedMessages, 2);
  assert.equal(f.calls[0]!.messages[1].role, "user");
  const oversized = await f.conversation(user);
  await f.seed(oversized, 2, () => "x".repeat(60000));
  const next = await f.chat(user, oversized, "范围说明");
  assert.match(next.output.contextNotice.message, /上一轮完整对话超过输入预算/);
  await f.processOne();
  const result = await f.run(user, next.id);
  assert.equal(result.output.contextNotice.includedMessageIds.length, 0);
  assert.equal(result.output.contextNotice.omittedMessages, 2);
  assert.ok(
    !f.calls
      .at(-1)!
      .messages.some((row) => row.content.includes("x".repeat(100))),
  );
});

test("stored summary with changed source is excluded visibly and creates no implicit memory task", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user),
    rows = await f.seed(conversation, 2);
  const { run } = await f.build(user, conversation);
  await f.processOne();
  assert.equal((await f.run(user, run.id)).status, "succeeded");
  await db.query("UPDATE messages SET text='new source' WHERE id=$1", [
    rows[0]!.id,
  ]);
  const queued = await f.chat(user, conversation, "普通问题");
  await f.processOne();
  const done = await f.run(user, queued.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.output.contextNotice.usedMemory, false);
  assert.match(done.output.contextNotice.message, /摘要来源已变化/);
  assert.equal(f.calls.length, 2);
  assert.ok(
    !f.calls[1]!.messages.some((row) => row.content.includes("对话记忆资料")),
  );
});

test("concurrent identical build requests enqueue once and quota is checked at enqueue", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 2);
  const estimate = await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/estimate`,
    { version: 0 },
  );
  const body = { key: randomUUID(), estimateId: estimate.id, version: 0 };
  const requests = await Promise.all([
    f.request(
      user,
      "POST",
      `/conversations/${conversation}/memory/build`,
      body,
    ),
    f.request(
      user,
      "POST",
      `/conversations/${conversation}/memory/build`,
      body,
    ),
  ]);
  assert.equal(requests[0].id, requests[1].id);
  assert.equal(
    (await f.request(user, "GET", "/usage")).reserved,
    estimate.estimatedTokens,
  );
  await f.request(user, "POST", `/runs/${requests[0].id}/cancel`, {});
  await db.query("UPDATE usage SET consumed=9999999 WHERE owner=$1", [user.id]);
  await f.request(
    user,
    "POST",
    `/conversations/${conversation}/memory/build`,
    { ...body, key: randomUUID() },
    429,
  );
  assert.equal(f.calls.length, 0);
});

test("a two-call build captures one provider configuration even if personal settings change mid-run", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 50, (i) => "line" + i + "x".repeat(1800));
  const { estimate, run } = await f.build(user, conversation);
  assert.equal(estimate.callCount, 2);
  f.behavior(async (messages) => {
    if (f.calls.length === 1)
      await f.request(user, "PUT", "/ai-settings", {
        baseUrl: "https://fixture.example/v1",
        model: "new-model",
        apiKey: "fixture-personal-key",
      });
    return { text: JSON.stringify(summaryFor(messages)), tokens: 25 };
  });
  await f.processOne();
  assert.equal((await f.run(user, run.id)).status, "succeeded");
  assert.deepEqual(
    f.calls.map((call) => call.model),
    ["synthetic-model", "synthetic-model"],
  );
  f.behavior(undefined);
  const next = await f.chat(user, conversation, "新配置的普通聊天");
  await f.processOne();
  assert.equal((await f.run(user, next.id)).status, "succeeded");
  assert.equal(f.calls.at(-1)!.model, "new-model");
});

test("another worker expiring a lease fences the old memory result and preserves unknown reservation", async (t) => {
  const f = await fixture(t),
    otherWorker = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user);
  await f.seed(conversation, 2);
  const { estimate, run } = await f.build(user, conversation),
    entered = deferred(),
    release = deferred();
  f.behavior(async (messages) => {
    entered.resolve();
    await release.promise;
    return { text: JSON.stringify(summaryFor(messages)), tokens: 25 };
  });
  const processing = f.processOne();
  await entered.promise;
  await db.query(
    "UPDATE runs SET lease_until=now()-interval '1 minute' WHERE id=$1",
    [run.id],
  );
  await otherWorker.processOne();
  release.resolve();
  await processing;
  assert.equal((await f.run(user, run.id)).status, "outcome_unknown");
  assert.equal((await f.memory(user, conversation)).version, 0);
  assert.equal(
    (await f.request(user, "GET", "/usage")).reserved,
    estimate.estimatedTokens,
  );
  assert.equal(f.calls.length, 1);
  assert.equal(otherWorker.calls.length, 0);
});

test("formal interview still follows its own rules and does not inject conversation memory", async (t) => {
  const f = await fixture(t),
    user = await f.client(),
    conversation = await f.conversation(user, "interview");
  await f.request(user, "PUT", `/conversations/${conversation}/memory`, {
    version: 0,
    fixedBackground: "不应进入正式模拟的记忆标识",
  });
  f.behavior(async () => ({
    text: JSON.stringify({
      question: "请解释事件循环的执行顺序和边界",
      action: "next",
    }),
    tokens: 33,
  }));
  const run = await f.chat(user, conversation, "开始正式模拟");
  assert.equal(run.kind, "interview");
  await f.processOne();
  const done = await f.run(user, run.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.output.contextNotice, undefined);
  assert.ok(
    !f.calls[0]!.messages.some((row) =>
      row.content.includes("不应进入正式模拟的记忆标识"),
    ),
  );
  assert.match(f.calls[0]!.messages[0].content, /INTERVIEW_STEP/);
});
