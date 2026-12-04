import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { database, migrate, type Database } from "./db.ts";
import {
  generalRevision,
  initializeContent,
  reviewedRevision,
  type GeneralContentUpgradeResult,
} from "./content-upgrades.ts";

const seed = JSON.parse(
  await readFile(new URL("../src/data/bank.json", import.meta.url), "utf8"),
);
type Patch = (typeof generalRevision.patches)[number];
function item(bank: any, patch: Patch) {
  return bank[patch.entity].find((value: any) => value.id === patch.id);
}
function parent(bank: any, patch: Patch) {
  return patch.path
    .slice(0, -1)
    .reduce((value: any, key) => value[key], item(bank, patch));
}
function put(bank: any, patch: Patch, value: unknown) {
  parent(bank, patch)[patch.path.at(-1)!] = structuredClone(value);
}
function oldBank(qualityBefore = false) {
  const bank = structuredClone(seed);
  bank.version = reviewedRevision.bankVersion;
  for (const patch of generalRevision.patches) put(bank, patch, patch.before);
  const revised = new Set(
    generalRevision.patches
      .filter((patch) => patch.entity === "questions")
      .map((patch) => patch.id),
  );
  for (const question of bank.questions)
    if (revised.has(question.id))
      question.version = Math.max(1, (question.version || 1) - 1);
  if (qualityBefore) {
    bank.version = "2026.11.23-quality.1";
    for (const patch of reviewedRevision.patches) {
      const question = bank.questions.find(
        (value: any) => value.id === patch.id,
      );
      const target = patch.path
        .slice(0, -1)
        .reduce((value: any, key) => value[key], question);
      target[patch.path.at(-1)!] = patch.before;
      delete question.version;
    }
  }
  return bank;
}
const latest = async (db: Database) =>
  (await db.query("SELECT * FROM releases ORDER BY id DESC LIMIT 1")).rows[0];
const count = async (db: Database, table: string) =>
  Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
const generalResult = async (
  db: Database,
): Promise<GeneralContentUpgradeResult> =>
  (
    await db.query("SELECT detail FROM content_upgrades WHERE id=$1", [
      generalRevision.id,
    ])
  ).rows[0].detail;
async function memory(bank?: any, qualityRecorded = true) {
  const db = await database(undefined, ":memory:");
  await migrate(db);
  if (bank) {
    const release = (
      await db.query("INSERT INTO releases(bank) VALUES($1) RETURNING id", [
        JSON.stringify(bank),
      ])
    ).rows[0];
    if (qualityRecorded)
      await db.query(
        "INSERT INTO content_upgrades(id,release_id,detail) VALUES($1,$2,$3)",
        [
          reviewedRevision.id,
          release.id,
          JSON.stringify({
            id: reviewedRevision.id,
            sourceRelease: String(release.id),
            publishedRelease: null,
            seeded: false,
            applied: [],
            alreadyCurrent: [],
            conflicts: [],
          }),
        ],
      );
  }
  return db;
}
function graph(bank: any) {
  return {
    questions: bank.questions.map((q: any) => [q.id, q.topicId, q.chainId]),
    topics: bank.topics.map((t: any) => [
      t.id,
      t.questionIds,
      t.sections.map((s: any) => [s.id, s.questionIds]),
    ]),
    groups: bank.groups.map((g: any) => [g.id, g.chainIds]),
    chains: bank.chains.map((c: any) => [
      c.id,
      c.groupId,
      c.topicId,
      c.questionIds,
    ]),
    coverage: bank.coverage.map((c: any) => [c.id, c.existing, c.added]),
  };
}

test("general revision upgrades an already reviewed live bank without changing identities, links or history", async () => {
  const old = oldBank();
  const db = await memory(old);
  try {
    await initializeContent(db, seed);
    const updated = (await latest(db)).bank;
    const result = await generalResult(db);
    assert.equal(updated.questions.length, 1011);
    assert.deepEqual(graph(updated), graph(old));
    assert.deepEqual(updated, seed);
    assert.equal(result.applied.length, generalRevision.patches.length);
    assert.deepEqual(result.conflicts, []);
    assert.equal(result.alreadyCurrent.length, 0);
    assert.equal(result.sourceRelease, "1");
    assert.equal(result.publishedRelease, "2");
    assert.equal(await count(db, "releases"), 2);
    assert.equal(await count(db, "audits"), 1);
    assert.deepEqual(
      (await db.query("SELECT bank FROM releases WHERE id=1")).rows[0].bank,
      old,
    );
    const changes = new Set(
      result.applied
        .filter((patch) => patch.entity === "questions")
        .map((patch) => patch.id),
    );
    for (const question of updated.questions) {
      const previous = old.questions.find(
        (value: any) => value.id === question.id,
      );
      assert.equal(
        question.version,
        changes.has(question.id)
          ? (previous.version || 1) + 1
          : previous.version,
      );
    }
  } finally {
    await db.close();
  }
});

test("manual content, extra public questions and every private learning table survive the general upgrade", async () => {
  const old = oldBank();
  const questionPatch = generalRevision.patches.find(
    (patch) => patch.entity === "questions" && typeof patch.after === "string",
  )!;
  const coveragePatch = generalRevision.patches.find(
    (patch) => patch.entity === "coverage" && patch.path[0] === "title",
  )!;
  const currentPatch = generalRevision.patches.find(
    (patch) => patch.entity === "coverage" && patch.path[0] === "basis",
  )!;
  assert.ok(questionPatch && coveragePatch && currentPatch);
  put(old, questionPatch, "管理员已核验的自定义题目内容");
  item(old, questionPatch).version = 7;
  put(old, coveragePatch, "管理员自定义准备项");
  put(old, currentPatch, currentPatch.after);
  const extra = {
    ...structuredClone(old.questions[0]),
    id: "public-general-extra",
    version: 4,
  };
  old.questions.push(extra);
  old.topics[0].questionIds.push(extra.id);
  old.topics[0].sections[0].questionIds.push(extra.id);
  const db = await memory(old);
  try {
    await db.query(
      "INSERT INTO users(id,username,password) VALUES('general-owner','general-owner','test-only')",
    );
    await db.query(
      "INSERT INTO sessions(token,user_id,csrf,expires_at) VALUES('general-session','general-owner','kept-csrf',now()+interval '1 day')",
    );
    await db.query(
      "INSERT INTO conversations(id,owner,title,mode,context) VALUES('general-chat','general-owner','保留对话','chat','{\"custom\":true}')",
    );
    await db.query(
      "INSERT INTO runs(id,owner,conversation_id,kind,key,input,output,status) VALUES('general-run','general-owner','general-chat','chat','kept-key','{}','{\"text\":\"保留回复\"}','succeeded')",
    );
    await db.query(
      "INSERT INTO messages(id,conversation_id,role,text,run_id) VALUES('general-message','general-chat','assistant','保留回复','general-run')",
    );
    await db.query(
      "INSERT INTO candidates(id,owner,question,checks,saved) VALUES('general-private','general-owner',$1,'[]',true)",
      [JSON.stringify(extra)],
    );
    await db.query(
      "INSERT INTO candidate_versions(question_id,version,question) VALUES('general-private',1,$1)",
      [JSON.stringify(extra)],
    );
    await db.query(
      "INSERT INTO notes(id,owner,message_id,title,content) VALUES('general-note','general-owner','general-message','保留笔记','保留原有笔记内容')",
    );
    await db.query(
      "INSERT INTO usage(owner,consumed,reserved) VALUES('general-owner',17,0)",
    );
    const tables = [
      "users",
      "sessions",
      "conversations",
      "runs",
      "messages",
      "candidates",
      "candidate_versions",
      "notes",
      "usage",
    ];
    const before = new Map();
    for (const table of tables)
      before.set(table, (await db.query(`SELECT * FROM ${table}`)).rows);
    await initializeContent(db, seed);
    const updated = (await latest(db)).bank;
    const result = await generalResult(db);
    assert.equal(updated.questions.length, 1012);
    assert.deepEqual(graph(updated), graph(old));
    assert.deepEqual(
      updated.questions.find((q: any) => q.id === extra.id),
      extra,
    );
    assert.equal(
      parent(updated, questionPatch)[questionPatch.path.at(-1)!],
      "管理员已核验的自定义题目内容",
    );
    assert.equal(
      parent(updated, coveragePatch)[coveragePatch.path.at(-1)!],
      "管理员自定义准备项",
    );
    assert.equal(result.conflicts.length, 2);
    assert.equal(result.alreadyCurrent.length, 1);
    assert.equal(
      item(updated, questionPatch).version,
      result.applied.some(
        (patch) =>
          patch.entity === "questions" && patch.id === questionPatch.id,
      )
        ? 8
        : 7,
    );
    for (const patch of [questionPatch, coveragePatch])
      assert.ok(
        result.conflicts.some(
          (conflict) =>
            conflict.entity === patch.entity &&
            conflict.id === patch.id &&
            conflict.path === patch.path.join(".") &&
            conflict.reason === "modified_field",
        ),
      );
    for (const table of tables)
      assert.deepEqual(
        (await db.query(`SELECT * FROM ${table}`)).rows,
        before.get(table),
        table,
      );
  } finally {
    await db.close();
  }
});

test("missing preparation items are reported rather than recreated or deleting other records", async () => {
  const old = oldBank();
  const id = generalRevision.patches.find(
    (patch) => patch.entity === "coverage",
  )!.id;
  old.coverage = old.coverage.filter((value: any) => value.id !== id);
  const db = await memory(old);
  try {
    await initializeContent(db, seed);
    const result = await generalResult(db);
    const updated = (await latest(db)).bank;
    assert.deepEqual(graph(updated), graph(old));
    assert.equal(
      updated.coverage.some((value: any) => value.id === id),
      false,
    );
    assert.equal(
      result.conflicts.length,
      generalRevision.patches.filter(
        (patch) => patch.entity === "coverage" && patch.id === id,
      ).length,
    );
    assert.ok(
      result.conflicts.every((conflict) => conflict.reason === "missing_item"),
    );
  } finally {
    await db.close();
  }
});

test("general initialization is idempotent under repeated and concurrent application starts", async () => {
  const db = await memory(oldBank());
  try {
    await Promise.all(
      Array.from({ length: 6 }, () => initializeContent(db, seed)),
    );
    await initializeContent(db, seed);
    assert.equal(await count(db, "releases"), 2);
    assert.equal(await count(db, "audits"), 1);
    assert.equal(
      Number(
        (
          await db.query(
            "SELECT count(*) AS n FROM content_upgrades WHERE id=$1",
            [generalRevision.id],
          )
        ).rows[0].n,
      ),
      1,
    );
    assert.deepEqual((await latest(db)).bank, seed);
  } finally {
    await db.close();
  }
});

test("a fresh generic seed records completion without republishing or incrementing question versions", async () => {
  const db = await memory();
  try {
    await Promise.all(
      Array.from({ length: 3 }, () => initializeContent(db, seed)),
    );
    const result = await generalResult(db);
    assert.equal(result.seeded, true);
    assert.equal(result.applied.length, 0);
    assert.equal(result.alreadyCurrent.length, generalRevision.patches.length);
    assert.deepEqual(result.conflicts, []);
    assert.equal(result.publishedRelease, null);
    assert.equal(await count(db, "releases"), 1);
    assert.equal(await count(db, "audits"), 0);
    assert.deepEqual((await latest(db)).bank, seed);
    // A historical quality marker can say seeded=true, but a later general
    // upgrade must describe this invocation rather than copying that history.
    await db.query("DELETE FROM content_upgrades WHERE id=$1", [
      generalRevision.id,
    ]);
    await initializeContent(db, seed);
    assert.equal((await generalResult(db)).seeded, false);
    assert.equal(await count(db, "releases"), 1);
  } finally {
    await db.close();
  }
});

test("quality and generic publications, audits and markers share one rollback boundary", async () => {
  const old = oldBank(true);
  const db = await memory(old, false);
  try {
    const failing: Database = {
      ...db,
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({
            query: async (sql, params) => {
              if (
                sql.startsWith("INSERT INTO audits") &&
                params?.[1] === generalRevision.id
              )
                throw new Error("injected general audit failure");
              return tx.query(sql, params);
            },
          }),
        ),
    };
    await assert.rejects(
      initializeContent(failing, seed),
      /injected general audit failure/,
    );
    assert.equal(await count(db, "releases"), 1);
    assert.equal(await count(db, "audits"), 0);
    assert.equal(await count(db, "content_upgrades"), 0);
    assert.deepEqual((await latest(db)).bank, old);
    const reviewed = await initializeContent(db, seed);
    const result = await generalResult(db);
    assert.equal(reviewed.publishedRelease, "4");
    assert.equal(result.sourceRelease, reviewed.publishedRelease);
    assert.equal(await count(db, "releases"), 3);
    assert.equal(await count(db, "audits"), 2);
    assert.deepEqual((await latest(db)).bank, seed);
  } finally {
    await db.close();
  }
});
