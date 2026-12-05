import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { database, migrate } from "./db.ts";
import { createConversationMemory } from "./conversation-memory.ts";
import type { ContextNotice } from "../packages/contracts/memory.ts";
import { createApp, passwordHash } from "./app.ts";
import type { Complete } from "./provider.ts";
const db = await database(undefined, ":memory:");
await migrate(db);
after(() => db.close());
const memory = createConversationMemory({
  db,
  inputByteLimit: 4096,
  describe: async () => ({
    fingerprint: "a".repeat(64),
    configured: true,
    model: "fixture",
  }),
});
async function fixture() {
  const owner = randomUUID(),
    cid = randomUUID();
  await db.query(
    "INSERT INTO users(id,username,password) VALUES($1,$1,'synthetic')",
    [owner],
  );
  await db.query(
    "INSERT INTO conversations(id,owner,title,mode) VALUES($1,$2,'fixture','chat')",
    [cid, owner],
  );
  await db.query(
    "INSERT INTO messages(id,conversation_id,role,text) SELECT $1||'-'||g,$1,CASE WHEN g%2=1 THEN 'user' ELSE 'assistant' END,repeat('项目使用Vue3并限制上传并发。',4) FROM generate_series(1,40) g",
    [cid],
  );
  return { owner, cid };
}
const notice = (inputBytes: number, omittedMessages = 0): ContextNotice => ({
  usedMemory: false,
  memoryVersion: null,
  memoryCoveredThrough: null,
  includedMessageIds: [],
  omittedMessages,
  inputBytes,
  inputByteLimit: 4096,
  message: null,
});
test("automatic memory is off by default and follows actual context budget rather than message count", async () => {
  const { owner, cid } = await fixture();
  assert.equal((await memory.status(owner, cid)).autoEnabled, false);
  assert.equal(
    await memory.prepareAutomatic(owner, cid, notice(4000, 20)),
    undefined,
  );
  await memory.change(owner, cid, { version: 0, autoEnabled: true });
  assert.equal(
    await memory.prepareAutomatic(owner, cid, notice(2000)),
    undefined,
  );
  const prepared = await memory.prepareAutomatic(owner, cid, notice(3300));
  assert.ok(prepared);
  assert.equal(prepared.plan.automatic, true);
  assert.ok(prepared.plan.chunks.length <= 2);
});
test("one automatic prefix is atomically claimed once and failure does not automatically repeat it", async () => {
  const { owner, cid } = await fixture();
  await memory.change(owner, cid, { version: 0, autoEnabled: true });
  const first = await memory.prepareAutomatic(owner, cid, notice(2000, 8));
  assert.ok(first);
  await db.transaction((tx) => memory.reserveAutomatic(tx, cid, first.plan));
  await assert.rejects(
    () => db.transaction((tx) => memory.reserveAutomatic(tx, cid, first.plan)),
    /已自动整理过/,
  );
  assert.equal(
    await memory.prepareAutomatic(owner, cid, notice(4000, 8)),
    undefined,
  );
});
test("unknown result blocks all automatic retries and exposes a safe notice", async () => {
  const { owner, cid } = await fixture();
  await memory.change(owner, cid, { version: 0, autoEnabled: true });
  await db.query(
    "INSERT INTO runs(id,owner,conversation_id,kind,key,input,status,reserved) VALUES($1,$2,$3,'memory',$1,'{}','outcome_unknown',0)",
    [randomUUID(), owner, cid],
  );
  assert.equal(
    await memory.prepareAutomatic(owner, cid, notice(4000, 8)),
    undefined,
  );
  assert.match(
    (await memory.status(owner, cid)).automaticNotice || "",
    /待核实/,
  );
  await memory.recordAutomaticError(
    owner,
    cid,
    new Error("internal-database-password-must-not-surface"),
  );
  assert.doesNotMatch(
    (await memory.status(owner, cid)).automaticNotice || "",
    /password/,
  );
});
test("disabling and deleting memory switch off automation and fence old plans", async () => {
  const { owner, cid } = await fixture();
  const saved = await memory.change(owner, cid, {
    version: 0,
    autoEnabled: true,
  });
  const prepared = await memory.prepareAutomatic(owner, cid, notice(4000, 1));
  assert.ok(prepared);
  const disabled = await memory.change(owner, cid, {
    version: saved.version,
    enabled: false,
  });
  assert.equal(disabled.autoEnabled, false);
  await assert.rejects(() => memory.verify(db, cid, prepared.plan), /已变化/);
  assert.equal(
    await memory.prepareAutomatic(owner, cid, notice(4000, 2)),
    undefined,
  );
  const reset = await memory.change(
    owner,
    cid,
    { version: disabled.version },
    true,
  );
  assert.equal(reset.autoEnabled, false);
  assert.equal(reset.fixedBackground, "");
});

test("successful chat schedules automation only after consent and keeps the completed reply independent", async (t) => {
  let calls = 0;
  const complete: Complete = async () => {
    calls++;
    return { text: "这是独立完成的普通回答", tokens: 35 };
  };
  const origin = "http://127.0.0.1:5173",
    runtime = await createApp({
      db,
      origin,
      worker: false,
      dailyTokens: 1_000_000,
      complete,
      contextInputByteLimit: 4096,
    });
  t.after(() => runtime.app.close());
  const owner = randomUUID(),
    password = "synthetic-automatic-password";
  await db.query("INSERT INTO users(id,username,password) VALUES($1,$1,$2)", [
    owner,
    passwordHash(password),
  ]);
  const login = await runtime.app.inject({
    method: "POST",
    url: "/quiz/api/v1/auth/login",
    headers: { origin },
    payload: { username: owner, password },
  });
  assert.equal(login.statusCode, 200, login.body);
  const headers = {
    origin,
    cookie: String(login.headers["set-cookie"]).split(";")[0]!,
    "x-csrf-token": login.json().csrf,
  };
  async function api(method: string, path: string, payload?: any) {
    const result = await runtime.app.inject({
      method: method as any,
      url: "/quiz/api/v1" + path,
      headers,
      payload,
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json();
  }
  const conversation = await api("POST", "/conversations", {
      title: "自动整理fixture",
      mode: "chat",
    }),
    cid = conversation.id;
  await db.query(
    "INSERT INTO messages(id,conversation_id,role,text) SELECT $1||'-'||g,$1,CASE WHEN g%2=1 THEN 'user' ELSE 'assistant' END,repeat('项目使用Vue3并限制上传并发。',4) FROM generate_series(1,40) g",
    [cid],
  );
  const first = await api("POST", "/conversations/" + cid + "/messages", {
    key: randomUUID(),
    text: "继续解释任务恢复",
  });
  await runtime.processOne();
  assert.equal(calls, 1);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS total FROM runs WHERE conversation_id=$1 AND kind='memory'",
        [cid],
      )
    ).rows[0].total,
    0,
  );
  const state = await api("GET", "/conversations/" + cid + "/memory");
  await api("PUT", "/conversations/" + cid + "/memory", {
    version: state.version,
    autoEnabled: true,
  });
  const second = await api("POST", "/conversations/" + cid + "/messages", {
    key: randomUUID(),
    text: "说明失败后如何重试",
  });
  await runtime.processOne();
  assert.equal(
    calls,
    2,
    "Scheduling never invokes the extra model inside the chat call",
  );
  const run = await api("GET", "/runs/" + second.id);
  assert.equal(run.status, "succeeded");
  assert.equal(run.output.text, "这是独立完成的普通回答");
  const automatic = (
    await db.query(
      "SELECT * FROM runs WHERE conversation_id=$1 AND kind='memory' ORDER BY created_at DESC LIMIT 1",
      [cid],
    )
  ).rows[0];
  assert.ok(automatic);
  assert.equal(automatic.status, "queued");
  assert.equal(automatic.input.plan.automatic, true);
  await api("POST", "/runs/" + automatic.id + "/cancel");
  assert.equal((await api("GET", "/runs/" + first.id)).status, "succeeded");
  assert.equal((await api("GET", "/runs/" + second.id)).status, "succeeded");
});
