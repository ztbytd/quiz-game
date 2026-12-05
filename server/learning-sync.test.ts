import { test, after } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { database } from "./db.ts";
import { createApp, passwordHash } from "./app.ts";
import type {
  LearningOperation,
  LearningBaselineData,
  LearningSessionData,
} from "../packages/contracts/learning-sync.ts";

const db = await database(undefined, ":memory:"),
  origin = "http://127.0.0.1:5173",
  password = "learning-sync-fixture-password",
  stored = passwordHash(password);
after(async () => db.close());
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const empty = (): LearningBaselineData => ({
  progress: {
    version: 3,
    records: {},
    session: null,
    history: [],
    evidence: {},
    dailyGoal: 10,
    activity: {},
    xp: 0,
  },
  questionVersions: {},
});
const record = () => ({
  status: "new" as const,
  attempts: 0,
  correct: 0,
  note: "",
  draft: "",
  bookmarked: false,
});
type Client = { id: string; cookie: string; csrf: string };
async function fixture(t: TestContext, enabled = true) {
  const main = await createApp({
    db,
    origin,
    worker: false,
    dailyTokens: 0,
    learningSyncEnabled: enabled,
  });
  const base =
    (await main.app.listen({ host: "127.0.0.1", port: 0 })) + "/quiz/api/v1";
  t.after(async () => main.app.close());
  async function client(): Promise<Client> {
    const id = randomUUID();
    await db.query("INSERT INTO users(id,username,password) VALUES($1,$1,$2)", [
      id,
      stored,
    ]);
    const response = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username: id, password }),
    });
    assert.equal(response.status, 200);
    const data: any = await response.json();
    assert.equal(data.capabilities.learningSync, enabled ? 1 : undefined);
    return {
      id,
      cookie: response.headers.get("set-cookie")!.split(";")[0]!,
      csrf: data.csrf,
    };
  }
  async function request(
    c: Client,
    method: string,
    path: string,
    body?: any,
    expected: number | number[] = 200,
    headers: Record<string, string> = {},
  ) {
    const response = await fetch(base + path, {
      method,
      headers: {
        origin,
        cookie: c.cookie,
        "x-csrf-token": c.csrf,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const serialized = await response.text();
    assert.ok(
      (Array.isArray(expected) ? expected : [expected]).includes(
        response.status,
      ),
      `Unexpected ${response.status}: ${serialized.slice(0, 3000)}`,
    );
    return JSON.parse(serialized);
  }
  const bank = (
    await db.query("SELECT bank FROM releases ORDER BY id DESC LIMIT 1")
  ).rows[0].bank;
  const questions = bank.questions.slice(0, 8),
    q = questions[0];
  const sync = (
    c: Client,
    deviceId: string,
    operations: LearningOperation[] = [],
    more: any = {},
  ) => request(c, "POST", "/learning/sync", { deviceId, operations, ...more });
  async function baseline(
    c: Client,
    deviceId: string,
    data?: LearningBaselineData,
  ) {
    const serialized = data ? JSON.stringify(data) : "",
      chunks: string[] = [];
    for (let i = 0; i < serialized.length;) {
      let end = Math.min(serialized.length, i + 64000);
      if (
        end < serialized.length &&
        /[\uD800-\uDBFF]/.test(serialized[end - 1]!)
      )
        end--;
      chunks.push(serialized.slice(i, end));
      i = end;
    }
    const input = {
      opId: randomUUID(),
      deviceId,
      choice: data ? "local" : "empty",
      expectedVersion: 0,
      fingerprint: sha("backup:" + serialized),
      backupConfirmed: true,
      source: "account",
      ...(data
        ? {
            payloadHash: sha(serialized),
            totalBytes: Buffer.byteLength(serialized),
            chunkCount: chunks.length,
          }
        : {}),
    };
    let upload = await request(c, "POST", "/learning/baseline", input);
    for (let index = 0; index < chunks.length; index++)
      await request(
        c,
        "PUT",
        `/learning/baseline/${upload.uploadId}/chunks/${index}`,
        { text: chunks[index] },
      );
    if (data)
      upload = await request(
        c,
        "POST",
        `/learning/baseline/${upload.uploadId}/complete`,
        { deviceId },
      );
    return { upload, input, chunks };
  }
  const enroll = (c: Client, deviceId: string) =>
    request(c, "POST", "/learning/enroll", {
      deviceId,
      baselineVersion: 1,
      choice: "account",
      backupConfirmed: true,
    });
  const operation = (deviceId: string, body: any): LearningOperation => ({
    opId: randomUUID(),
    deviceId,
    ...body,
  });
  const attempt = (
    deviceId: string,
    body: any = {},
  ): Extract<LearningOperation, { type: "attempt" }> =>
    operation(deviceId, {
      type: "attempt",
      attemptId: randomUUID(),
      questionId: q.id,
      questionVersion: q.version || 1,
      grade: "good",
      ...body,
    }) as Extract<LearningOperation, { type: "attempt" }>;
  const field = (
    deviceId: string,
    name: string,
    baseVersion: number,
    value: any,
    extra: any = {},
  ): LearningOperation =>
    operation(deviceId, {
      type: "field.set",
      field: name,
      entityId: name === "goal" ? "dailyGoal" : q.id,
      questionVersion: q.version || 1,
      baseVersion,
      value,
      ...extra,
    });
  const session = (id = randomUUID()): LearningSessionData => ({
    id,
    title: "合成练习",
    mode: "oral",
    questionIds: [q.id],
    index: 0,
    answers: {},
    startedAt: "2026-12-01T00:00:00Z",
    questionSnapshots: { [q.id]: q },
  });
  return {
    ...main,
    client,
    request,
    bank,
    questions,
    q,
    sync,
    baseline,
    enroll,
    operation,
    attempt,
    field,
    session,
  };
}

test("learning sync defaults off and status is read-only; real auth, Origin and CSRF protect enrollment", async (t) => {
  const f = await fixture(t, false),
    c = await f.client();
  const status = await f.request(c, "GET", "/learning/status?deviceId=first");
  assert.equal(status.enabled, false);
  assert.equal(status.enrolled, false);
  assert.equal(
    (await db.query("SELECT 1 FROM learning_accounts WHERE owner=$1", [c.id]))
      .rows.length,
    0,
  );
  await f.request(
    { ...c, cookie: "" },
    "GET",
    "/learning/status",
    undefined,
    401,
  );
  await f.request(
    c,
    "POST",
    "/learning/enroll",
    {
      deviceId: "first",
      baselineVersion: 1,
      choice: "account",
      backupConfirmed: true,
    },
    403,
    { origin: "https://foreign.invalid" },
  );
  await f.request(
    c,
    "POST",
    "/learning/enroll",
    {
      deviceId: "first",
      baselineVersion: 1,
      choice: "account",
      backupConfirmed: true,
    },
    403,
    { "x-csrf-token": "wrong" },
  );
  assert.equal(
    (
      await f.request(
        c,
        "POST",
        "/learning/sync",
        { deviceId: "first", operations: [] },
        503,
      )
    ).code,
    "LEARNING_SYNC_DISABLED",
  );
});

test("explicit unique baseline preserves one legacy aggregate, large notes, history and the originating device session", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    data = empty();
  data.progress.records[f.q.id] = {
    ...record(),
    attempts: 12,
    correct: 8,
    status: "learning",
    note: "长笔记🙂".repeat(12000),
    draft: "回答要点",
    bookmarked: true,
  };
  data.questionVersions[f.q.id] = f.q.version || 1;
  data.progress.activity = { "2026-11-01": 12 };
  data.progress.xp = 87;
  data.progress.dailyGoal = 20;
  data.progress.history = [
    { ...f.session(), completedAt: "2026-12-01T01:00:00Z" },
  ];
  data.progress.session = f.session();
  const { upload, input } = await f.baseline(c, "first", data);
  assert.equal(upload.status, "completed");
  assert.equal(upload.nextMissingChunk, null);
  assert.equal(
    (await f.request(c, "POST", "/learning/baseline", input)).uploadId,
    upload.uploadId,
  );
  const status = await f.request(c, "GET", "/learning/status?deviceId=first");
  assert.equal(status.enrolled, true);
  assert.equal(status.serverSeq, "1");
  const page = await f.sync(c, "first"),
    patch = page.events[0].patch;
  assert.equal(patch.baseline.xp, 87);
  assert.equal(patch.baseline.records[f.q.id].attempts, 12);
  assert.equal(
    patch.baseline.records[f.q.id].note,
    data.progress.records[f.q.id]!.note,
  );
  assert.equal(patch.baseline.session, null);
  assert.equal(patch.deviceSessions[0].session.id, data.progress.session.id);
  assert.equal(
    patch.baseline.history[0].questionSnapshots[f.q.id].prompt,
    f.q.prompt,
  );
  assert.equal(patch.fieldVersions["note:" + f.q.id], 1);
  assert.equal(patch.fieldVersions["goal:dailyGoal"], 1);
  assert.equal(
    (await db.query("SELECT 1 FROM learning_attempts WHERE owner=$1", [c.id]))
      .rows.length,
    0,
  );
  await f.request(
    c,
    "POST",
    "/learning/sync",
    { deviceId: "second", operations: [] },
    409,
  );
  assert.equal((await f.enroll(c, "second")).enrolled, true);
  assert.equal(
    (
      await f.request(
        c,
        "POST",
        "/learning/baseline",
        { ...input, opId: randomUUID(), deviceId: "second" },
        409,
      )
    ).code,
    "BASELINE_EXISTS",
  );
});

test("two offline devices append immutable attempts once; server receipt sequence controls XP, review and Shanghai activity", async (t) => {
  const f = await fixture(t),
    c = await f.client();
  await f.baseline(c, "a");
  await f.enroll(c, "b");
  const first = f.attempt("a", {
      grade: "easy",
      correct: true,
      occurredAt: "2099-01-01T00:00:00Z",
    }),
    second = f.attempt("b", {
      grade: "again",
      correct: false,
      occurredAt: "2000-01-01T00:00:00Z",
    });
  const [a, b] = await Promise.all([
    f.sync(c, "a", [first], { afterSeq: "1" }),
    f.sync(c, "b", [second], { afterSeq: "1" }),
  ]);
  assert.equal(
    new Set([a.acknowledgements[0].serverSeq, b.acknowledgements[0].serverSeq])
      .size,
    2,
  );
  const replay = await f.sync(c, "a", [first]);
  assert.equal(replay.acknowledgements[0].duplicate, true);
  const last = replay.events.at(-1).patch.records[f.q.id];
  assert.equal(last.attempts, 2);
  assert.equal(last.correct, 1);
  assert.notEqual(last.lastReviewedAt.slice(0, 4), "2099");
  assert.notEqual(last.lastReviewedAt.slice(0, 4), "2000");
  assert.equal(replay.events.at(-1).patch.xp, 17);
  const day = (
    await db.query(
      "SELECT (clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date::text AS day",
    )
  ).rows[0].day;
  assert.equal(replay.events.at(-1).patch.activity[day], 2);
  const duplicateDifferentOp = { ...first, opId: randomUUID(), deviceId: "b" };
  await f.sync(c, "b", [duplicateDifferentOp]);
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS total FROM learning_attempts WHERE owner=$1",
        [c.id],
      )
    ).rows[0].total,
    2,
  );
  assert.equal(
    (
      await db.query(
        "SELECT xp::text AS xp FROM learning_accounts WHERE owner=$1",
        [c.id],
      )
    ).rows[0].xp,
    "17",
  );
  const bad = { ...first, grade: "again" as const };
  assert.equal(
    (
      await f.request(
        c,
        "POST",
        "/learning/sync",
        { deviceId: "a", operations: [bad] },
        409,
      )
    ).code,
    "OP_ID_REUSED",
  );
});

test("field CAS preserves both versions and explicit merge or dismissal resolves conflicts across devices", async (t) => {
  const f = await fixture(t),
    c = await f.client();
  await f.baseline(c, "a");
  await f.enroll(c, "b");
  const a = f.field("a", "note", 0, "来自设备A"),
    b = f.field("b", "note", 0, "来自设备B");
  await f.sync(c, "a", [a]);
  const result = await f.sync(c, "b", [b]);
  const conflict = result.acknowledgements[0];
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.conflict.current.value, "来自设备A");
  assert.equal(conflict.conflict.incoming.value, "来自设备B");
  const replay = await f.sync(c, "b", [b]);
  assert.equal(replay.acknowledgements[0].duplicate, true);
  const merge = f.field("b", "note", 1, "A与B的合并内容", {
    resolvesOpId: b.opId,
  });
  const merged = await f.sync(c, "b", [merge]);
  assert.equal(merged.acknowledgements[0].status, "accepted");
  assert.deepEqual(merged.events.at(-1).patch.resolvedConflictIds, [b.opId]);
  assert.equal(merged.events.at(-1).patch.fieldVersions["note:" + f.q.id], 2);
  const bookmark = f.field("a", "bookmark", 0, true),
    goal = f.field("a", "goal", 1, 25);
  const independent = await f.sync(c, "a", [bookmark, goal]);
  assert.ok(
    independent.acknowledgements.every((ack: any) => ack.status === "accepted"),
  );
  const stale = f.field("b", "goal", 1, 30);
  await f.sync(c, "b", [stale]);
  const dismiss = f.operation("b", {
    type: "conflict.dismiss",
    conflictOpId: stale.opId,
  });
  const dismissed = await f.sync(c, "b", [dismiss]);
  assert.deepEqual(dismissed.events.at(-1).patch.resolvedConflictIds, [
    stale.opId,
  ]);
  const stored = (
    await db.query(
      "SELECT data FROM learning_records WHERE owner=$1 AND question_id=$2",
      [c.id, f.q.id],
    )
  ).rows[0].data;
  assert.equal(stored.note, "A与B的合并内容");
  assert.equal(stored.bookmarked, true);
});

test("fixed upper pagination excludes later commits until next round and signed cursors bind account and bounds", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    other = await f.client();
  await f.baseline(c, "a");
  await f.baseline(other, "other");
  const operations = Array.from({ length: 17 }, () => f.attempt("a"));
  const first = await f.sync(c, "a", operations, { afterSeq: "0", limit: 3 });
  assert.equal(first.upperSeq, "18");
  assert.equal(first.hasMore, true);
  await f.sync(c, "a", [f.attempt("a")], { afterSeq: first.upperSeq });
  const all = first.events.map((e: any) => e.serverSeq);
  let page = first;
  while (page.hasMore) {
    page = await f.sync(c, "a", [], { cursor: page.nextCursor, limit: 3 });
    assert.equal(page.upperSeq, "18");
    all.push(...page.events.map((e: any) => e.serverSeq));
  }
  assert.equal(page.lastSeq, "18");
  assert.equal(page.nextCursor, null);
  assert.deepEqual(
    all,
    Array.from({ length: 18 }, (_, index) => String(index + 1)),
  );
  const later = await f.sync(c, "a", [], { afterSeq: page.lastSeq });
  assert.deepEqual(
    later.events.map((e: any) => e.serverSeq),
    ["19"],
  );
  await f.request(
    other,
    "POST",
    "/learning/sync",
    { deviceId: "other", operations: [], cursor: first.nextCursor },
    400,
  );
  await f.request(
    c,
    "POST",
    "/learning/sync",
    { deviceId: "a", operations: [], cursor: first.nextCursor + "tamper" },
    400,
  );
});

test("question ownership, archived versions and immutable reference snapshots are enforced", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    other = await f.client();
  await f.baseline(c, "a");
  await f.baseline(other, "b");
  const personalId = randomUUID();
  await db.query(
    "INSERT INTO candidates(id,owner,question,checks,saved,version) VALUES($1,$2,$3::jsonb,'[]',true,1)",
    [personalId, c.id, JSON.stringify({ ...f.q, id: personalId, version: 1 })],
  );
  const owned = f.attempt("a", { questionId: personalId, questionVersion: 1 });
  assert.equal(
    (await f.sync(c, "a", [owned])).acknowledgements[0].status,
    "accepted",
  );
  const foreign = f.attempt("b", {
    questionId: personalId,
    questionVersion: 1,
  });
  const denied = await f.sync(other, "b", [foreign]);
  assert.equal(denied.acknowledgements[0].status, "rejected");
  assert.equal(denied.acknowledgements[0].code, "QUESTION_UNAVAILABLE");
  const missing = f.attempt("a", {
    questionId: "unknown-question",
    questionVersion: 1,
  });
  assert.equal(
    (await f.sync(c, "a", [missing])).acknowledgements[0].status,
    "rejected",
  );
  const versionMissing = f.attempt("a", { questionVersion: 999999 });
  assert.equal(
    (await f.sync(c, "a", [versionMissing])).acknowledgements[0].status,
    "rejected",
  );
  await db.query("UPDATE candidates SET saved=false WHERE id=$1", [personalId]);
  assert.equal(
    (
      await f.sync(c, "a", [
        { ...owned, opId: randomUUID(), attemptId: randomUUID() },
      ])
    ).acknowledgements[0].status,
    "accepted",
  );
  const invalid = { ...f.attempt("a"), questionId: "__proto__" };
  await f.request(
    c,
    "POST",
    "/learning/sync",
    { deviceId: "a", operations: [invalid] },
    400,
  );
});

test("unfinished sessions transfer only through explicit dual-version resume and stale source edits cannot overwrite", async (t) => {
  const f = await fixture(t),
    c = await f.client();
  await f.baseline(c, "a");
  await f.enroll(c, "b");
  const draft = f.session();
  const saved = await f.sync(c, "a", [
    f.operation("a", { type: "session.save", baseVersion: 1, session: draft }),
  ]);
  assert.equal(saved.acknowledgements[0].status, "accepted");
  const read = await f.sync(c, "b");
  assert.equal(read.events.at(-1).patch.deviceSessions[0].deviceId, "a");
  const resume = await f.sync(c, "b", [
    f.operation("b", {
      type: "session.resume",
      sourceDeviceId: "a",
      sourceVersion: 2,
      baseVersion: 0,
    }),
  ]);
  assert.equal(resume.acknowledgements[0].status, "accepted");
  const states = resume.events.at(-1).patch.deviceSessions;
  assert.equal(states.find((s: any) => s.deviceId === "a").session, null);
  assert.equal(
    states.find((s: any) => s.deviceId === "b").session.id,
    draft.id,
  );
  const stale = await f.sync(c, "a", [
    f.operation("a", {
      type: "session.save",
      baseVersion: 2,
      session: { ...draft, index: 1 },
    }),
  ]);
  assert.equal(stale.acknowledgements[0].status, "conflict");
  const completed = { ...draft, index: 1, completedAt: "2026-12-02T00:00:00Z" };
  const finish = await f.sync(c, "b", [
    f.operation("b", { type: "session.complete", session: completed }),
  ]);
  assert.equal(finish.acknowledgements[0].status, "accepted");
  assert.equal(
    finish.events.at(-1).patch.history[0].questionSnapshots[f.q.id].prompt,
    f.q.prompt,
  );
  assert.equal(
    finish.events
      .at(-1)
      .patch.deviceSessions.find((s: any) => s.deviceId === "b").session,
    null,
  );
  const repeated = await f.sync(c, "a", [
    f.operation("a", { type: "session.complete", session: completed }),
  ]);
  assert.equal(repeated.acknowledgements[0].status, "accepted");
  assert.equal(repeated.events.at(-1).patch.history, undefined);
  const conflict = await f.sync(c, "a", [
    f.operation("a", {
      type: "session.complete",
      session: { ...completed, title: "另一份内容" },
    }),
  ]);
  assert.equal(conflict.acknowledgements[0].status, "conflict");
  assert.equal(
    conflict.acknowledgements[0].conflict.current.value.title,
    "合成练习",
  );
});

test("session snapshot retains the beginning version even when baseline record uses a newer question", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    qid = randomUUID(),
    old = { ...f.q, id: qid, version: 1, prompt: "历史题目初始版本" },
    updated = { ...old, version: 2, prompt: "后来修订的问题" };
  const oldBank = { ...f.bank, questions: [...f.bank.questions, old] };
  await db.query(
    "INSERT INTO releases(bank,by_user) VALUES($1::jsonb,'fixture')",
    [JSON.stringify(oldBank)],
  );
  await db.query(
    "INSERT INTO releases(bank,by_user) VALUES($1::jsonb,'fixture')",
    [JSON.stringify({ ...oldBank, questions: [...f.bank.questions, updated] })],
  );
  const data = empty();
  data.progress.records[qid] = record();
  data.questionVersions[qid] = 2;
  data.progress.history = [
    {
      ...f.session(),
      questionIds: [qid],
      questionSnapshots: { [qid]: old },
      completedAt: "2026-12-01T01:00:00Z",
    },
  ];
  await f.baseline(c, "a", data);
  const event = (await f.sync(c, "a")).events[0];
  assert.equal(
    event.patch.baseline.history[0].questionSnapshots[qid].version,
    1,
  );
  assert.equal(event.patch.questionSnapshots[qid].version, 2);
});

test("baseline chunks are owner isolated, immutable, hash checked and retryable without partial account changes", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    other = await f.client(),
    serialized = JSON.stringify(empty()),
    body = {
      opId: randomUUID(),
      deviceId: "a",
      choice: "local",
      expectedVersion: 0,
      fingerprint: sha("backup"),
      backupConfirmed: true,
      source: "account",
      payloadHash: sha(serialized),
      totalBytes: Buffer.byteLength(serialized),
      chunkCount: 2,
    };
  const upload = await f.request(c, "POST", "/learning/baseline", body),
    cut = Math.floor(serialized.length / 2);
  await f.request(
    other,
    "GET",
    `/learning/baseline/${upload.uploadId}`,
    undefined,
    404,
  );
  assert.equal(
    (
      await f.request(
        c,
        "POST",
        `/learning/baseline/${upload.uploadId}/complete`,
        { deviceId: "a" },
        409,
      )
    ).code,
    "BASELINE_INCOMPLETE",
  );
  const first = await f.request(
    c,
    "PUT",
    `/learning/baseline/${upload.uploadId}/chunks/0`,
    { text: serialized.slice(0, cut) },
  );
  const duplicate = await f.request(
    c,
    "PUT",
    `/learning/baseline/${upload.uploadId}/chunks/0`,
    { text: serialized.slice(0, cut) },
  );
  assert.equal(first.receivedBytes, duplicate.receivedBytes);
  await f.request(
    c,
    "PUT",
    `/learning/baseline/${upload.uploadId}/chunks/0`,
    { text: "changed" },
    409,
  );
  await f.request(c, "PUT", `/learning/baseline/${upload.uploadId}/chunks/1`, {
    text: serialized.slice(cut).replace("10", "11"),
  });
  assert.equal(
    (
      await f.request(
        c,
        "POST",
        `/learning/baseline/${upload.uploadId}/complete`,
        { deviceId: "a" },
        400,
      )
    ).code,
    "BASELINE_HASH_MISMATCH",
  );
  assert.equal(
    (await f.request(c, "GET", "/learning/status?deviceId=a")).baselineVersion,
    0,
  );
  await f.request(c, "DELETE", `/learning/baseline/${upload.uploadId}`);
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM learning_baseline_chunks WHERE upload_id=$1",
        [upload.uploadId],
      )
    ).rows.length,
    0,
  );
  const { upload: done } = await f.baseline(c, "a");
  await f.request(
    c,
    "DELETE",
    `/learning/baseline/${done.uploadId}`,
    undefined,
    409,
  );
});

test("multi-megabyte legacy baseline travels in bounded UTF8 chunks and retains every long note", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    data = empty();
  for (const q of f.questions) {
    data.progress.records[q.id] = { ...record(), note: "长笔记".repeat(30000) };
    data.questionVersions[q.id] = q.version || 1;
  }
  assert.ok(Buffer.byteLength(JSON.stringify(data)) > 2 * 1048576);
  const { chunks } = await f.baseline(c, "a", data);
  assert.ok(chunks.length > 10);
  const page = await f.sync(c, "a");
  for (const q of f.questions)
    assert.equal(
      page.events[0].patch.baseline.records[q.id].note,
      data.progress.records[q.id]!.note,
    );
});

test("baseline uniqueness races, pending upload limits and guest consent never guess or sum old aggregates", async (t) => {
  const f = await fixture(t),
    c = await f.client();
  const base = {
    deviceId: "a",
    choice: "empty",
    expectedVersion: 0,
    fingerprint: sha("backup"),
    backupConfirmed: true,
    source: "guest",
  };
  await f.request(
    c,
    "POST",
    "/learning/baseline",
    { ...base, opId: randomUUID() },
    400,
  );
  const choices = await Promise.all([
    f.request(
      c,
      "POST",
      "/learning/baseline",
      {
        ...base,
        source: "account",
        opId: randomUUID(),
      },
      [200, 409],
    ),
    f.request(
      c,
      "POST",
      "/learning/baseline",
      { ...base, guestConsent: true, opId: randomUUID() },
      [200, 409],
    ),
  ]);
  assert.equal(
    choices.filter((value) => value.status === "completed").length,
    1,
  );
  assert.equal(
    choices.filter((value) => value.code === "BASELINE_EXISTS").length,
    1,
  );
  assert.equal((await f.sync(c, "a")).events.length, 1);
  const second = await f.client(),
    pending = {
      deviceId: "b",
      choice: "local",
      expectedVersion: 0,
      fingerprint: sha("pending"),
      backupConfirmed: true,
      source: "account",
      payloadHash: sha("pending"),
      totalBytes: 10,
      chunkCount: 1,
    };
  for (let i = 0; i < 3; i++)
    await f.request(second, "POST", "/learning/baseline", {
      ...pending,
      opId: randomUUID(),
    });
  assert.equal(
    (
      await f.request(
        second,
        "POST",
        "/learning/baseline",
        { ...pending, opId: randomUUID() },
        429,
      )
    ).code,
    "BASELINE_UPLOAD_LIMIT",
  );
  const imported = f.field("a", "note", 0, "访客笔记", { source: "guest" });
  assert.equal(
    (await f.sync(c, "a", [imported])).acknowledgements[0].code,
    "IMPORT_CONFIRMATION_REQUIRED",
  );
  const confirmed = { ...imported, opId: randomUUID(), confirmedImport: true };
  assert.equal(
    (await f.sync(c, "a", [confirmed])).acknowledgements[0].status,
    "accepted",
  );
});

test("per-operation savepoints preserve accepted attempts around invalid field values, without partial mutations", async (t) => {
  const f = await fixture(t),
    c = await f.client();
  await f.baseline(c, "a");
  const values = await f.sync(c, "a", [
    f.attempt("a"),
    f.field("a", "goal", 1, 1000),
    f.field("a", "note", 0, 123),
    f.attempt("a"),
  ]);
  assert.deepEqual(
    values.acknowledgements.map((a: any) => a.status),
    ["accepted", "rejected", "rejected", "accepted"],
  );
  assert.equal(
    (
      await db.query(
        "SELECT xp::text AS xp FROM learning_accounts WHERE owner=$1",
        [c.id],
      )
    ).rows[0].xp,
    "20",
  );
  assert.equal(
    (
      await db.query(
        "SELECT value FROM learning_fields WHERE owner=$1 AND field='goal'",
        [c.id],
      )
    ).rows[0].value,
    10,
  );
  assert.equal(
    (
      await db.query(
        "SELECT data FROM learning_records WHERE owner=$1 AND question_id=$2",
        [c.id, f.q.id],
      )
    ).rows[0].data.attempts,
    2,
  );
  await f.request(
    c,
    "POST",
    "/learning/sync",
    {
      deviceId: "a",
      operations: [f.field("a", "note", 0, "x".repeat(1100000))],
    },
    413,
  );
});

test("invalid baseline contents roll back all projections while preserving the resumable upload", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    data = empty();
  data.progress.records[f.q.id] = record();
  data.questionVersions[f.q.id] = f.q.version || 1;
  data.progress.records["missing-private-question"] = record();
  data.questionVersions["missing-private-question"] = 1;
  const serialized = JSON.stringify(data),
    body = {
      opId: randomUUID(),
      deviceId: "a",
      choice: "local",
      expectedVersion: 0,
      fingerprint: sha("legacy"),
      backupConfirmed: true,
      source: "account",
      payloadHash: sha(serialized),
      totalBytes: Buffer.byteLength(serialized),
      chunkCount: 1,
    };
  const upload = await f.request(c, "POST", "/learning/baseline", body);
  await f.request(c, "PUT", `/learning/baseline/${upload.uploadId}/chunks/0`, {
    text: serialized,
  });
  await f.request(
    c,
    "POST",
    `/learning/baseline/${upload.uploadId}/complete`,
    { deviceId: "a" },
    400,
  );
  assert.equal(
    (await db.query("SELECT 1 FROM learning_records WHERE owner=$1", [c.id]))
      .rows.length,
    0,
  );
  assert.equal(
    (
      await db.query("SELECT 1 FROM learning_question_refs WHERE owner=$1", [
        c.id,
      ])
    ).rows.length,
    0,
  );
  assert.equal(
    (await f.request(c, "GET", `/learning/baseline/${upload.uploadId}`))
      .receivedBytes,
    Buffer.byteLength(serialized),
  );
  assert.equal(
    (await f.request(c, "GET", "/learning/status?deviceId=a")).baselineVersion,
    0,
  );
});

test("sequence values beyond JavaScript safe integers stay exact and cursors work across API instances", async (t) => {
  const f = await fixture(t),
    otherInstance = await fixture(t),
    c = await f.client();
  await f.baseline(c, "a");
  const starting = "9007199254740992";
  await db.query(
    "UPDATE learning_accounts SET server_seq=$2::bigint WHERE owner=$1",
    [c.id, starting],
  );
  const result = await f.sync(
    c,
    "a",
    [f.attempt("a"), f.attempt("a"), f.attempt("a")],
    { afterSeq: starting, limit: 1 },
  );
  assert.equal(result.upperSeq, "9007199254740995");
  assert.equal(result.events[0].serverSeq, "9007199254740993");
  const next = await otherInstance.sync(c, "a", [], {
    cursor: result.nextCursor,
    limit: 2,
  });
  assert.deepEqual(
    next.events.map((e: any) => e.serverSeq),
    ["9007199254740994", "9007199254740995"],
  );
  assert.equal(next.lastSeq, "9007199254740995");
  const secret = (
    await db.query(
      "SELECT cursor_secret FROM learning_accounts WHERE owner=$1",
      [c.id],
    )
  ).rows[0].cursor_secret;
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
});

test("UTF8 chunk limits and Unicode boundaries are enforced before PostgreSQL writes", async (t) => {
  const f = await fixture(t),
    c = await f.client(),
    body = {
      opId: randomUUID(),
      deviceId: "a",
      choice: "local",
      expectedVersion: 0,
      fingerprint: sha("unicode"),
      backupConfirmed: true,
      source: "account",
      payloadHash: sha("unicode"),
      totalBytes: 1000000,
      chunkCount: 4,
    };
  const upload = await f.request(c, "POST", "/learning/baseline", body);
  await f.request(
    c,
    "PUT",
    `/learning/baseline/${upload.uploadId}/chunks/0`,
    { text: "中".repeat(100000) },
    413,
  );
  await f.request(
    c,
    "PUT",
    `/learning/baseline/${upload.uploadId}/chunks/0`,
    { text: "\ud83d" },
    400,
  );
  assert.equal(
    (await f.request(c, "GET", `/learning/baseline/${upload.uploadId}`))
      .receivedBytes,
    0,
  );
});
