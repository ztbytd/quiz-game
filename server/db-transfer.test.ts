import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { database, migrate, type Database } from "./db.ts";
import { createAiSettings } from "./ai-settings.ts";
import {
  assertKnownTables,
  checksum,
  readTables,
  restoreIntoEmpty,
  TransferError,
  validateEnvelope,
  type Rows,
  type TransferEnvelope,
  type TransferPayload,
} from "../scripts/db-transfer.ts";
import type { ProviderConfig } from "./provider.ts";

async function fixture(
  t: TestContext,
  migrateSchema = true,
): Promise<Database> {
  const db = await database(undefined, ":memory:");
  t.after(() => db.close());
  if (migrateSchema) await migrate(db);
  return db;
}

const payloadFor = (tables: Rows): TransferPayload => ({
  format: "zhixu-offline-db-transfer",
  version: 4,
  exportedAt: "2026-12-05T00:00:00.000Z",
  sessionsExcluded: true,
  tables,
});
const envelopeFor = (
  payload: TransferEnvelope["payload"],
): TransferEnvelope => ({
  payload,
  sha256: checksum(payload),
});
const hasCode = (code: string) => (error: unknown) =>
  error instanceof TransferError && error.code === code;
async function addUser(db: Database) {
  await db.query(
    "INSERT INTO users(id,username,password,created_at) VALUES('learner','learner','fixture-password','2026-12-01T00:00:00Z')",
  );
}

test("v4 transfers personal AI ciphertext, message order, and memory revisions unchanged", async (t) => {
  const source = await fixture(t);
  await addUser(source);
  await source.query(
    "INSERT INTO conversations(id,owner,title,mode) VALUES('conversation','learner','学习','chat')",
  );
  await source.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('message','conversation','user','解释闭包')",
  );
  const summary = {
    goals: [
      {
        text: "复习闭包",
        sources: [{ messageId: "message", quote: "解释闭包" }],
      },
    ],
    facts: [],
    constraints: [],
    decisions: [],
    corrections: [],
    openQuestions: [],
    assumptions: [],
  };
  await source.query(
    "INSERT INTO conversation_memories(conversation_id,version,enabled,fixed_background,summary,summary_origin,covered_through) VALUES('conversation',3,true,'使用 Vue3',$1::jsonb,'user',1)",
    [JSON.stringify(summary)],
  );
  await source.query(
    "INSERT INTO conversation_memory_revisions(conversation_id,version,memory) VALUES('conversation',2,$1::jsonb)",
    [JSON.stringify({ fixedBackground: "早期背景", summary, enabled: true })],
  );
  await source.query(
    "INSERT INTO conversation_memory_estimates(id,owner,conversation_id,base_version,provider_fingerprint,plan,expires_at) VALUES('estimate','learner','conversation',3,'test-provider','{}',now()+interval '5 minutes')",
  );
  await source.query("INSERT INTO releases(id,bank) VALUES(7,$1::jsonb)", [
    JSON.stringify({ questions: [{ id: "question-a" }] }),
  ]);
  const encryptionKey = randomBytes(32).toString("base64");
  const apiKey = "fake-transfer-personal-api-key-1234";
  const settings = createAiSettings({
    db: source,
    encryptionKey,
    dailyTokens: 1000,
  });
  await settings.save("learner", {
    baseUrl: "https://personal.example/v1",
    model: "fixture-model",
    apiKey,
  });
  const tables = await readTables(source);
  const originalSettings = tables.user_ai_settings[0]!;
  assert.match(String(originalSettings.api_key_cipher), /^v1:/);
  assert.equal(typeof originalSettings.updated_at, "string");
  assert.equal(originalSettings.owner, "learner");
  const envelope = envelopeFor(payloadFor(tables));
  assert.equal(envelope.payload.version, 4);
  assert.equal(JSON.stringify(envelope).includes(apiKey), false);
  assert.equal(JSON.stringify(envelope).includes(encryptionKey), false);

  const target = await fixture(t, false);
  const restored = await restoreIntoEmpty(target, validateEnvelope(envelope));
  assert.equal(restored.tableCounts.user_ai_settings, 1);
  assert.equal(restored.latestPublicQuestions, 1);
  const restoredTables = await readTables(target);
  assert.deepEqual(restoredTables, tables);
  assert.deepEqual(restoredTables.user_ai_settings[0], originalSettings);
  assert.equal(restored.tableCounts.conversation_memories, 1);
  assert.equal(restored.tableCounts.conversation_memory_revisions, 1);
  assert.deepEqual(
    restoredTables.conversation_memories,
    tables.conversation_memories,
  );
  assert.deepEqual(
    restoredTables.conversation_memory_revisions,
    tables.conversation_memory_revisions,
  );
  assert.equal(Object.hasOwn(tables, "conversation_memory_estimates"), false);
  assert.equal(
    (await target.query("SELECT 1 FROM conversation_memory_estimates")).rows
      .length,
    0,
  );
  assert.equal(Object.hasOwn(tables, "conversation_catalogs"), false);
  assert.equal(
    (
      await target.query(
        "SELECT count(*)::int AS n FROM conversation_catalogs WHERE owner='learner'",
      )
    ).rows[0].n,
    1,
  );
  const max = BigInt(String(tables.messages[0]!.sequence));
  const inserted = await target.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('next-message','conversation','user','继续') RETURNING sequence::text AS sequence",
  );
  assert.ok(
    BigInt(inserted.rows[0].sequence) > max,
    "legacy insert without sequence remains safe after restore",
  );
  let selected: ProviderConfig | undefined;
  const restoredSettings = createAiSettings({
    db: target,
    encryptionKey,
    dailyTokens: 1000,
    providerFactory: (config) => {
      selected = config;
      return async () => ({ text: "OK", tokens: 1 });
    },
  });
  await restoredSettings.resolve("learner");
  assert.equal(selected?.apiKey, apiKey);
  assert.equal(selected?.model, "fixture-model");
  const wrongKey = createAiSettings({
    db: target,
    encryptionKey: randomBytes(32).toString("base64"),
    dailyTokens: 1000,
  });
  await assert.rejects(wrongKey.resolve("learner"), /个人 AI 密钥无法读取/);
});

test("legacy source export and v1 import add only an empty AI settings table without changing the source or envelope", async (t) => {
  const source = await fixture(t);
  await addUser(source);
  await source.query("DROP TABLE user_ai_settings");
  const names = await assertKnownTables(source);
  assert.equal(names.includes("user_ai_settings"), false);
  const tables = await readTables(source);
  assert.deepEqual(tables.user_ai_settings, []);
  assert.equal(
    (await assertKnownTables(source)).includes("user_ai_settings"),
    false,
  );

  const legacyTables = { ...tables };
  delete legacyTables.user_ai_settings;
  delete legacyTables.conversation_memories;
  delete legacyTables.conversation_memory_revisions;
  const legacy = envelopeFor({ ...payloadFor(legacyTables), version: 1 });
  const unchanged = JSON.stringify(legacy);
  const normalized = validateEnvelope(legacy);
  assert.equal(normalized.version, 4);
  assert.deepEqual(normalized.tables.user_ai_settings, []);
  assert.equal(JSON.stringify(legacy), unchanged);
  assert.equal(Object.hasOwn(legacy.payload.tables, "user_ai_settings"), false);
  const target = await fixture(t, false);
  const restored = await restoreIntoEmpty(target, normalized);
  assert.equal(restored.tableCounts.user_ai_settings, 0);
  assert.equal(restored.tableCounts.users, 1);
  assert.deepEqual(await readTables(target), tables);

  const tampered = structuredClone(legacy);
  tampered.payload.tables.users[0]!.username = "tampered";
  assert.throws(() => validateEnvelope(tampered), hasCode("CHECKSUM_MISMATCH"));
  for (const table of ["unknown_table", "user_ai_settings"]) {
    const extra = structuredClone(legacy.payload);
    extra.tables[table] = [];
    assert.throws(
      () => validateEnvelope(envelopeFor(extra)),
      hasCode("UNEXPECTED_TABLES"),
    );
  }
  const missingV2 = envelopeFor(payloadFor(legacyTables));
  assert.throws(
    () => validateEnvelope(missingV2),
    hasCode("UNEXPECTED_TABLES"),
  );
});

test("v2 and legacy source exports preserve microsecond message order without writing the source", async (t) => {
  const source = await fixture(t);
  await addUser(source);
  await source.query(
    "INSERT INTO conversations(id,owner,title,mode) VALUES('conversation','learner','旧对话','chat')",
  );
  await source.query(
    "INSERT INTO messages(id,conversation_id,role,text,created_at) VALUES('later','conversation','assistant','后一句','2026-12-05 08:00:00.000002+08'),('earlier','conversation','user','先一句','2026-12-05 00:00:00.000001+00')",
  );
  await source.query("ALTER TABLE messages DROP COLUMN sequence");
  const tables = await readTables(source);
  assert.equal(
    tables.messages.find((row) => row.id === "earlier")!.sequence,
    "1",
  );
  assert.equal(
    tables.messages.find((row) => row.id === "later")!.sequence,
    "2",
  );
  assert.equal(
    (
      await source.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='sequence'",
      )
    ).rows.length,
    0,
  );
  const oldTables = structuredClone(tables);
  delete oldTables.conversation_memories;
  delete oldTables.conversation_memory_revisions;
  oldTables.messages = oldTables.messages.map((row) => {
    const copy = { ...row };
    delete copy.sequence;
    return copy;
  });
  const legacy = envelopeFor({ ...payloadFor(oldTables), version: 2 });
  const bytes = JSON.stringify(legacy);
  const normalized = validateEnvelope(legacy);
  assert.equal(JSON.stringify(legacy), bytes);
  assert.deepEqual(normalized.tables.messages, tables.messages);
  const target = await fixture(t, false);
  await restoreIntoEmpty(target, normalized);
  assert.deepEqual(await readTables(target), tables);
  const appended = await target.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('after-import','conversation','user','新消息') RETURNING sequence::text AS sequence",
  );
  assert.equal(appended.rows[0].sequence, "3");
  for (const sequence of ["0", "-1", "9223372036854775808", "1.2"]) {
    const invalid = structuredClone(normalized);
    invalid.tables.messages[0]!.sequence = sequence;
    assert.throws(
      () => validateEnvelope(envelopeFor(invalid)),
      hasCode("INVALID_MESSAGE_SEQUENCE"),
    );
  }
  const duplicate = structuredClone(normalized);
  duplicate.tables.messages[1]!.sequence =
    duplicate.tables.messages[0]!.sequence;
  assert.throws(
    () => validateEnvelope(envelopeFor(duplicate)),
    hasCode("INVALID_MESSAGE_SEQUENCE"),
  );
  const unknownMetadata = structuredClone(normalized);
  unknownMetadata.tables.conversation_catalogs = [];
  assert.throws(
    () => validateEnvelope(envelopeFor(unknownMetadata)),
    hasCode("UNEXPECTED_TABLES"),
  );
});

test("v3 archives and legacy read-only sources gain empty memory tables without source mutation", async (t) => {
  const source = await fixture(t);
  await addUser(source);
  await source.query("DROP TABLE conversation_memory_estimates");
  await source.query("DROP TABLE conversation_memory_revisions");
  await source.query("DROP TABLE conversation_memories");
  const tables = await readTables(source);
  assert.deepEqual(tables.conversation_memories, []);
  assert.deepEqual(tables.conversation_memory_revisions, []);
  assert.equal(
    (await assertKnownTables(source)).includes("conversation_memories"),
    false,
  );
  const legacyTables = structuredClone(tables);
  delete legacyTables.conversation_memories;
  delete legacyTables.conversation_memory_revisions;
  const envelope = envelopeFor({ ...payloadFor(legacyTables), version: 3 });
  const original = JSON.stringify(envelope);
  const normalized = validateEnvelope(envelope);
  assert.equal(normalized.version, 4);
  assert.equal(JSON.stringify(envelope), original);
  const target = await fixture(t, false);
  await restoreIntoEmpty(target, normalized);
  assert.deepEqual(await readTables(target), tables);
  const invalid = structuredClone(envelope);
  invalid.payload.tables.conversation_memories = [];
  invalid.sha256 = checksum(invalid.payload);
  assert.throws(() => validateEnvelope(invalid), hasCode("UNEXPECTED_TABLES"));
});

test("source schema still rejects missing existing tables and unknown tables", async (t) => {
  const source = await fixture(t);
  await source.query("DROP TABLE invitations");
  await assert.rejects(
    readTables(source),
    hasCode("UNEXPECTED_DATABASE_SCHEMA"),
  );
  await migrate(source);
  await source.query("CREATE TABLE unexpected_private_data (id text)");
  await assert.rejects(
    readTables(source),
    hasCode("UNEXPECTED_DATABASE_SCHEMA"),
  );
});
