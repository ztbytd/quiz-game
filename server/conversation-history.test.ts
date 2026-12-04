import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { database, migrate } from "./db.ts";
import { repairHistorySequence } from "./history-schema.ts";
import { createApp, passwordHash } from "./app.ts";

const origin = "http://127.0.0.1:5173";
const db = await database(undefined, ":memory:");
const options = { db, origin, dailyTokens: 1_000_000, worker: false };
const main = await createApp(options);
const password = "fixture-history-password";
const storedPassword = passwordHash(password);
let base = "";
interface Client {
  id: string;
  cookie: string;
  csrf: string;
  base: string;
}
async function call(
  client: Client,
  method: string,
  path: string,
  body?: unknown,
  status = 200,
) {
  const response = await fetch(client.base + path, {
    method,
    headers: {
      origin,
      cookie: client.cookie,
      "x-csrf-token": client.csrf,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, status, text);
  return JSON.parse(text);
}
async function learner(target = base): Promise<Client> {
  const id = randomUUID();
  await db.query("INSERT INTO users(id,username,password) VALUES($1,$1,$2)", [
    id,
    storedPassword,
  ]);
  const response = await fetch(target + "/auth/login", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: id, password }),
  });
  assert.equal(response.status, 200);
  const identity: any = await response.json();
  assert.equal(identity.capabilities.conversationHistory, 1);
  return {
    id,
    cookie: response.headers.get("set-cookie")!.split(";")[0]!,
    csrf: identity.csrf,
    base: target,
  };
}
async function conversations(client: Client, count: number) {
  await db.query(
    `INSERT INTO conversations(id,owner,title,mode,updated_at)
    SELECT $1 || '-chat-' || lpad(i::text,3,'0'),$1,'历史会话' || i,'chat',
      '2026-12-01T00:00:00.000000Z'::timestamptz + i * interval '1 microsecond'
    FROM generate_series(1,$2::int) i`,
    [client.id, count],
  );
  return Array.from(
    { length: count },
    (_, i) => client.id + "-chat-" + String(i + 1).padStart(3, "0"),
  );
}
before(async () => {
  base =
    (await main.app.listen({ host: "127.0.0.1", port: 0 })) + "/quiz/api/v1";
});
after(async () => {
  await main.app.close();
  await db.close();
});

test("authenticated learners get capability while old list and detail shapes remain compatible", async () => {
  const client = await learner();
  assert.equal(
    (await call(client, "GET", "/me")).capabilities.conversationHistory,
    1,
  );
  await call(
    { ...client, cookie: "" },
    "GET",
    "/conversations?limit=30",
    undefined,
    401,
  );
  const ids = await conversations(client, 155);
  const legacy = await call(client, "GET", "/conversations");
  assert.equal(legacy.items.length, 100);
  assert.equal(Object.hasOwn(legacy, "nextCursor"), false);
  assert.equal(typeof legacy.items[0].updated_at, "string");
  const detail = await call(client, "GET", "/conversations/" + ids[0]);
  assert.deepEqual(detail.messages, []);
  assert.deepEqual(detail.runs, []);
  assert.equal(detail.conversation.id, ids[0]);
});

test("155 conversations paginate without duplicates or microsecond anchor loss", async () => {
  const client = await learner();
  const ids = await conversations(client, 155);
  const found: string[] = [];
  let cursor: string | null = null;
  let pageCount = 0;
  do {
    const page = await call(
      client,
      "GET",
      "/conversations?limit=30" +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
    );
    assert.ok(page.items.length <= 30);
    assert.equal(typeof page.listRevision, "string");
    assert.match(page.generation, /^[0-9a-f]{32}$/);
    found.push(...page.items.map((item: any) => item.id));
    cursor = page.nextCursor;
    assert.equal(page.hasMore, !!cursor);
    pageCount++;
  } while (cursor);
  assert.equal(pageCount, 6);
  assert.deepEqual(found, ids.reverse());
  assert.equal(new Set(found).size, 155);
});

test("identical timestamps use stable C identifier order and cursors bind owner and query", async () => {
  const a = await learner(),
    b = await learner();
  const ids = await conversations(a, 5);
  await db.query(
    "UPDATE conversations SET updated_at='2026-12-01T00:00:00.123456Z' WHERE owner=$1",
    [a.id],
  );
  const first = await call(
    a,
    "GET",
    "/conversations?limit=2&q=" + encodeURIComponent("历史"),
  );
  const next = await call(
    a,
    "GET",
    "/conversations?limit=2&q=" +
      encodeURIComponent("历史") +
      "&cursor=" +
      first.nextCursor,
  );
  assert.deepEqual(
    [...first.items, ...next.items].map((item) => item.id),
    ids.reverse().slice(0, 4),
  );
  assert.equal(
    (
      await call(
        b,
        "GET",
        "/conversations?limit=2&q=" +
          encodeURIComponent("历史") +
          "&cursor=" +
          first.nextCursor,
        undefined,
        400,
      )
    ).code,
    "INVALID_CURSOR",
  );
  assert.equal(
    (
      await call(
        a,
        "GET",
        "/conversations?limit=2&q=other&cursor=" + first.nextCursor,
        undefined,
        400,
      )
    ).code,
    "INVALID_CURSOR",
  );
  assert.equal(
    (
      await call(
        a,
        "GET",
        "/conversations?limit=2&cursor=not-json",
        undefined,
        400,
      )
    ).code,
    "INVALID_CURSOR",
  );
  for (const suffix of [
    "limit=0",
    "limit=101",
    "limit=1.2",
    "q=" + "a".repeat(101),
    "q=%00",
    "unknown=value",
  ])
    await call(a, "GET", "/conversations?" + suffix, undefined, 400);
});

test("Chinese and code searches cover all history with literal wildcard characters and private excerpts", async () => {
  const a = await learner(),
    b = await learner();
  const ids = await conversations(a, 155);
  const code = "sum(a_b)%\\value!";
  await db.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('search-code',$1,'assistant',$2),('search-false',$3,'assistant',$4)",
    [
      ids[0],
      "较早的一段代码 " + code + " 需要逐字找到",
      ids[1],
      "sum(aXb)999value",
    ],
  );
  await db.query(
    "UPDATE conversations SET title='分布式锁与幂等' WHERE id=$1",
    [ids[2]],
  );
  const bIds = await conversations(b, 1);
  await db.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('search-private',$1,'user',$2)",
    [bIds[0], code],
  );
  const body = await call(
    a,
    "GET",
    "/conversations?limit=30&q=" + encodeURIComponent(code),
  );
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].id, ids[0]);
  assert.equal(body.items[0].matchType, "message");
  assert.equal(body.items[0].messageId, "search-code");
  assert.ok(body.items[0].excerpt.includes(code));
  assert.ok(Array.from(body.items[0].excerpt).length <= 160);
  assert.equal(JSON.stringify(body).includes("search-private"), false);
  const title = await call(
    a,
    "GET",
    "/conversations?limit=30&q=" + encodeURIComponent("锁"),
  );
  assert.equal(title.items[0].id, ids[2]);
  assert.equal(title.items[0].matchType, "title");
  assert.equal(title.items[0].messageId, null);
  assert.equal(
    (
      await call(
        a,
        "GET",
        "/conversations?limit=30&q=" + encodeURIComponent("不存在的词"),
      )
    ).items.length,
    0,
  );
  assert.equal(
    (await call(a, "GET", "/conversations?limit=30&q=%20%20")).items.length,
    30,
  );
});

test("catalog changes are transactional, account isolated, and include legacy SQL writes", async () => {
  const a = await learner(),
    b = await learner();
  const ids = await conversations(a, 3);
  const first = await call(a, "GET", "/conversations?limit=1");
  await conversations(b, 1);
  await call(a, "GET", "/conversations?limit=1&cursor=" + first.nextCursor);
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.query(
        "UPDATE conversations SET title='rolled back' WHERE id=$1",
        [ids[0]],
      );
      throw new Error("roll back fixture");
    }),
  );
  await call(a, "GET", "/conversations?limit=1&cursor=" + first.nextCursor);
  const mutate = async (work: () => Promise<unknown>) => {
    const page = await call(a, "GET", "/conversations?limit=1");
    await work();
    const conflict = await call(
      a,
      "GET",
      "/conversations?limit=1&cursor=" + page.nextCursor,
      undefined,
      409,
    );
    assert.equal(conflict.code, "LIST_CHANGED");
  };
  await mutate(() =>
    db.query("UPDATE conversations SET title='changed' WHERE id=$1", [ids[0]]),
  );
  await mutate(() =>
    db.query(
      "INSERT INTO messages(id,conversation_id,role,text) VALUES('catalog-legacy',$1,'user','old backend insert')",
      [ids[0]],
    ),
  );
  await mutate(() =>
    db.query(
      "UPDATE messages SET text='old backend update' WHERE id='catalog-legacy'",
    ),
  );
  await mutate(() =>
    db.query("DELETE FROM messages WHERE id='catalog-legacy'"),
  );
  await mutate(() =>
    db.query("DELETE FROM conversations WHERE id=$1", [ids[2]]),
  );
  const stable = await call(a, "GET", "/conversations?limit=1");
  await db.query(
    "UPDATE conversations SET title=title,updated_at=updated_at WHERE id=$1",
    [ids[0]],
  );
  await call(a, "GET", "/conversations?limit=1&cursor=" + stable.nextCursor);
});

test("150-message history pages in both directions and around a selected message", async () => {
  const client = await learner();
  const [conversation] = await conversations(client, 1);
  await db.query(
    `INSERT INTO messages(id,conversation_id,role,text,created_at)
    SELECT $1 || '-message-' || lpad(i::text,3,'0'),$1,CASE WHEN i%2=0 THEN 'assistant' ELSE 'user' END,
    '消息' || i,'2026-12-01T01:00:00Z'::timestamptz+i*interval '1 microsecond' FROM generate_series(1,150) i`,
    [conversation],
  );
  const path = "/conversations/" + conversation + "/messages";
  const latest = await call(client, "GET", path);
  assert.equal(latest.messages.length, 40);
  assert.equal(latest.messages[0].text, "消息111");
  assert.equal(latest.messages.at(-1).text, "消息150");
  assert.equal(latest.hasOlder, true);
  assert.equal(latest.hasNewer, false);
  const all = [...latest.messages];
  let previous = latest.previousCursor;
  while (previous) {
    const page = await call(client, "GET", path + "?before=" + previous);
    all.unshift(...page.messages);
    previous = page.previousCursor;
  }
  assert.equal(all.length, 150);
  assert.deepEqual(
    all.map((item) => item.text),
    Array.from({ length: 150 }, (_, i) => "消息" + (i + 1)),
  );
  assert.equal(new Set(all.map((item) => item.sequence)).size, 150);
  const around = await call(
    client,
    "GET",
    path + "?around=" + conversation + "-message-075",
  );
  assert.equal(around.messages.length, 40);
  assert.ok(around.messages.some((item: any) => item.text === "消息75"));
  assert.equal(around.hasOlder, true);
  assert.equal(around.hasNewer, true);
  const forward = await call(
    client,
    "GET",
    path + "?after=" + around.nextCursor,
  );
  assert.equal(
    Number(forward.messages[0].sequence) >
      Number(around.messages.at(-1).sequence),
    true,
  );
  const beginning = await call(
    client,
    "GET",
    path + "?around=" + conversation + "-message-001",
  );
  const ending = await call(
    client,
    "GET",
    path + "?around=" + conversation + "-message-150",
  );
  assert.equal(beginning.messages.length, 40);
  assert.equal(beginning.hasOlder, false);
  assert.equal(ending.messages.length, 40);
  assert.equal(ending.hasNewer, false);
  assert.equal(
    (await call(client, "GET", "/conversations/" + conversation)).messages
      .length,
    150,
  );
});

test("message pagination verifies conversation ownership, anchor identity and cursor scope", async () => {
  const a = await learner(),
    b = await learner();
  const ids = await conversations(a, 2);
  await db.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('scope-a',$1,'user','a'),('scope-b',$1,'assistant','b'),('scope-foreign',$2,'user','foreign')",
    ids,
  );
  const path = "/conversations/" + ids[0] + "/messages";
  const latest = await call(a, "GET", path + "?limit=1");
  await call(b, "GET", path, undefined, 404);
  assert.equal(
    (
      await call(
        b,
        "GET",
        path + "?before=" + latest.previousCursor,
        undefined,
        400,
      )
    ).code,
    "INVALID_CURSOR",
  );
  await call(
    a,
    "GET",
    "/conversations/" + ids[1] + "/messages?before=" + latest.previousCursor,
    undefined,
    400,
  );
  await call(a, "GET", path + "?around=scope-foreign", undefined, 404);
  await call(
    a,
    "GET",
    path +
      "?before=" +
      latest.previousCursor +
      "&after=" +
      latest.previousCursor,
    undefined,
    400,
  );
  await call(a, "GET", path + "?limit=101", undefined, 400);
  const payload = JSON.parse(
    Buffer.from(latest.previousCursor, "base64url").toString(),
  );
  payload.sequence = "9223372036854775808";
  await call(
    a,
    "GET",
    path +
      "?before=" +
      Buffer.from(JSON.stringify(payload)).toString("base64url"),
    undefined,
    400,
  );
});

test("catalog generation is shared across API instances and invalidates deliberately rotated cursors", async (t) => {
  const client = await learner();
  await conversations(client, 3);
  const page = await call(client, "GET", "/conversations?limit=1");
  const another = await createApp(options);
  t.after(() => another.app.close());
  const otherBase =
    (await another.app.listen({ host: "127.0.0.1", port: 0 })) + "/quiz/api/v1";
  await call(
    { ...client, base: otherBase },
    "GET",
    "/conversations?limit=1&cursor=" + page.nextCursor,
  );
  await db.query(
    "UPDATE conversation_catalogs SET generation=md5(random()::text) WHERE owner=$1",
    [client.id],
  );
  assert.equal(
    (
      await call(
        client,
        "GET",
        "/conversations?limit=1&cursor=" + page.nextCursor,
        undefined,
        409,
      )
    ).code,
    "LIST_CHANGED",
  );
});

test("legacy schema migration preserves every old message field and sequence defaults survive import repair", async () => {
  const legacy = await database(undefined, ":memory:");
  try {
    await migrate(legacy);
    await legacy.query(
      "DROP TRIGGER zhixu_conversation_catalog_changed ON conversations",
    );
    await legacy.query(
      "DROP TRIGGER zhixu_message_catalog_changed ON messages",
    );
    await legacy.query("DROP TABLE conversation_catalogs");
    await legacy.query("ALTER TABLE messages DROP COLUMN sequence");
    await legacy.query(
      "INSERT INTO users(id,username,password) VALUES('legacy','legacy','fixture')",
    );
    await legacy.query(
      "INSERT INTO conversations(id,owner,title,mode) VALUES('legacy-chat','legacy','历史','chat')",
    );
    await legacy.query(`INSERT INTO messages(id,conversation_id,role,text,result,run_id,created_at) VALUES
      ('legacy-z','legacy-chat','user','原始文本',NULL,NULL,'2026-12-01T00:00:00.000001Z'),
      ('legacy-b','legacy-chat','assistant','完整结果','{"retained":true}','original-run','2026-12-01T00:00:00.000002Z'),
      ('legacy-a','legacy-chat','user','同刻顺序',NULL,NULL,'2026-12-01T00:00:00.000002Z')`);
    const before = (
      await legacy.query(
        'SELECT to_jsonb(m)::text AS value FROM messages m ORDER BY id COLLATE "C"',
      )
    ).rows;
    await migrate(legacy);
    await migrate(legacy);
    const after = (
      await legacy.query(
        "SELECT (to_jsonb(m)-'sequence')::text AS value FROM messages m ORDER BY id COLLATE \"C\"",
      )
    ).rows;
    assert.deepEqual(after, before);
    assert.deepEqual(
      (
        await legacy.query(
          "SELECT id,sequence::text AS sequence FROM messages ORDER BY sequence",
        )
      ).rows,
      [
        { id: "legacy-z", sequence: "1" },
        { id: "legacy-a", sequence: "2" },
        { id: "legacy-b", sequence: "3" },
      ],
    );
    await legacy.query(
      "INSERT INTO messages(id,conversation_id,role,text) VALUES('legacy-next','legacy-chat','user','旧版插入仍有效')",
    );
    assert.equal(
      (
        await legacy.query(
          "SELECT sequence::text AS sequence FROM messages WHERE id='legacy-next'",
        )
      ).rows[0].sequence,
      "4",
    );
    await legacy.query(
      "INSERT INTO messages(id,conversation_id,role,text,sequence) VALUES('imported','legacy-chat','user','显式恢复',900)",
    );
    await legacy.transaction(repairHistorySequence);
    await legacy.query(
      "INSERT INTO messages(id,conversation_id,role,text) VALUES('after-import','legacy-chat','user','恢复后继续')",
    );
    assert.equal(
      (
        await legacy.query(
          "SELECT sequence::text AS sequence FROM messages WHERE id='after-import'",
        )
      ).rows[0].sequence,
      "901",
    );
    await legacy.query(
      "ALTER SEQUENCE conversation_message_sequence RESTART WITH 2000",
    );
    await legacy.transaction(repairHistorySequence);
    await legacy.query(
      "INSERT INTO messages(id,conversation_id,role,text) VALUES('ahead','legacy-chat','user','不倒退')",
    );
    assert.equal(
      (
        await legacy.query(
          "SELECT sequence::text AS sequence FROM messages WHERE id='ahead'",
        )
      ).rows[0].sequence,
      "2000",
    );
  } finally {
    await legacy.close();
  }
});
