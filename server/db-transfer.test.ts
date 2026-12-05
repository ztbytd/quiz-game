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
import { learningTransferTables } from "../scripts/learning-transfer-tables.ts";
import { issueRecoveryCode } from "./account-recovery.ts";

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
  version: 5,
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

test("v5 transfers AI ciphertext, memory policy and all learning tables unchanged", async (t) => {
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
  await source.query(
    "UPDATE conversation_memories SET auto_enabled=true,auto_attempted_through=1,auto_notice='上次整理已停止'",
  );
  await source.query(
    "INSERT INTO learning_accounts(owner,server_seq,baseline_version,baseline_fingerprint,baseline_device,xp) VALUES('learner',1,1,'fixture-baseline','device',5)",
  );
  await source.query(
    "INSERT INTO learning_devices(owner,device_id,baseline_version) VALUES('learner','device',1)",
  );
  await source.query(
    "INSERT INTO learning_operations(owner,op_id,device_id,server_seq,type,entity_id,input_hash,operation,result,status) VALUES('learner','operation','device',1,'field.set','question-a','hash','{\"value\":true}','{\"version\":1}','applied')",
  );
  await source.query(
    "INSERT INTO learning_question_refs(owner,question_id,question_version,snapshot) VALUES('learner','question-a',1,'{\"id\":\"question-a\"}')",
  );
  await source.query(
    "INSERT INTO learning_records(owner,question_id,question_version,data,updated_seq) VALUES('learner','question-a',1,'{\"attempts\":1}',1)",
  );
  await source.query(
    "INSERT INTO learning_fields(owner,field,entity_id,version,value,updated_seq) VALUES('learner','bookmark','question-a',1,'true',1)",
  );
  await source.query(
    "INSERT INTO learning_activity(owner,day,count) VALUES('learner','2026-12-05',1)",
  );
  await source.query(
    "INSERT INTO learning_attempts(owner,attempt_id,question_id,question_version,grade,correct,accepted_at,activity_day,event_seq,content_hash) VALUES('learner','attempt','question-a',1,'good',true,now(),'2026-12-05',1,'hash')",
  );
  await source.query(
    "INSERT INTO learning_sessions(owner,session_id,data,content_hash,completed_seq,device_id) VALUES('learner','session','{\"id\":\"session\"}','hash',1,'device')",
  );
  await source.query(
    "INSERT INTO learning_device_sessions(owner,device_id,version,data,updated_seq) VALUES('learner','device',1,'{\"id\":\"unfinished\"}',1)",
  );
  await source.query(
    "INSERT INTO learning_baseline_uploads(id,owner,op_id,device_id,input_hash,fingerprint,payload_hash,total_bytes,chunk_count,received_bytes,source) VALUES('upload','learner','upload-op','device','hash','fingerprint','hash',2,1,2,'account')",
  );
  await source.query(
    "INSERT INTO learning_baseline_chunks(upload_id,chunk_index,text,byte_count,hash) VALUES('upload',0,'{}',2,'hash')",
  );
  const recovery = await issueRecoveryCode(source, "learner");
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
  assert.equal(envelope.payload.version, 5);
  assert.equal(JSON.stringify(envelope).includes(recovery.code), false);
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
  assert.equal(Object.hasOwn(tables, "account_recovery_codes"), false);
  assert.equal(
    (await target.query("SELECT 1 FROM account_recovery_codes")).rows.length,
    0,
  );
  for (const table of learningTransferTables)
    assert.equal(restored.tableCounts[table.name], 1);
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
  for (const table of learningTransferTables) delete legacyTables[table.name];
  delete legacyTables.user_ai_settings;
  delete legacyTables.conversation_memories;
  delete legacyTables.conversation_memory_revisions;
  const legacy = envelopeFor({ ...payloadFor(legacyTables), version: 1 });
  const unchanged = JSON.stringify(legacy);
  const normalized = validateEnvelope(legacy);
  assert.equal(normalized.version, 5);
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
  for (const table of learningTransferTables) delete oldTables[table.name];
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
  for (const table of learningTransferTables) delete legacyTables[table.name];
  delete legacyTables.conversation_memories;
  delete legacyTables.conversation_memory_revisions;
  const envelope = envelopeFor({ ...payloadFor(legacyTables), version: 3 });
  const original = JSON.stringify(envelope);
  const normalized = validateEnvelope(envelope);
  assert.equal(normalized.version, 5);
  assert.equal(JSON.stringify(envelope), original);
  const target = await fixture(t, false);
  await restoreIntoEmpty(target, normalized);
  assert.deepEqual(await readTables(target), tables);
  const invalid = structuredClone(envelope);
  invalid.payload.tables.conversation_memories = [];
  invalid.sha256 = checksum(invalid.payload);
  assert.throws(() => validateEnvelope(invalid), hasCode("UNEXPECTED_TABLES"));
});

test("v4 memory archives acquire disabled automatic policies and empty learning state without source writes", async (t) => {
  const source = await fixture(t);
  await addUser(source);
  await source.query(
    "INSERT INTO conversations(id,owner,title,mode) VALUES('conversation','learner','旧记忆','chat')",
  );
  await source.query(
    "INSERT INTO conversation_memories(conversation_id,version,fixed_background) VALUES('conversation',2,'Vue3项目')",
  );
  for (const table of [...learningTransferTables].reverse())
    await source.query(`DROP TABLE ${table.name}`);
  await source.query("DROP TABLE account_recovery_codes");
  await source.query(
    "ALTER TABLE conversation_memories DROP COLUMN auto_enabled,DROP COLUMN auto_attempted_through,DROP COLUMN auto_notice",
  );
  const tables = await readTables(source);
  assert.equal(tables.conversation_memories[0]!.auto_enabled, false);
  const oldTables = structuredClone(tables);
  for (const table of learningTransferTables) delete oldTables[table.name];
  for (const row of oldTables.conversation_memories)
    for (const field of [
      "auto_enabled",
      "auto_attempted_through",
      "auto_notice",
    ])
      delete row[field];
  const archive = envelopeFor({ ...payloadFor(oldTables), version: 4 });
  const original = JSON.stringify(archive);
  const normalized = validateEnvelope(archive);
  assert.equal(normalized.version, 5);
  assert.equal(JSON.stringify(archive), original);
  assert.equal(
    (
      await source.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name='conversation_memories' AND column_name='auto_enabled'",
      )
    ).rows.length,
    0,
  );
  const target = await fixture(t, false);
  await restoreIntoEmpty(target, normalized);
  assert.deepEqual(await readTables(target), tables);
  const invalid = structuredClone(archive);
  invalid.payload.tables.conversation_memories[0]!.auto_enabled = true;
  invalid.sha256 = checksum(invalid.payload);
  assert.throws(() => validateEnvelope(invalid), hasCode("UNEXPECTED_COLUMNS"));
});

test("source schema still rejects missing existing tables, unknown columns and unknown tables", async (t) => {
  const source = await fixture(t);
  await source.query("DROP TABLE invitations");
  await assert.rejects(
    readTables(source),
    hasCode("UNEXPECTED_DATABASE_SCHEMA"),
  );
  await migrate(source);
  await source.query(
    "ALTER TABLE users ADD COLUMN unexpected_private_column text",
  );
  await assert.rejects(
    readTables(source),
    hasCode("UNEXPECTED_DATABASE_SCHEMA"),
  );
  await source.query("ALTER TABLE users DROP COLUMN unexpected_private_column");
  await source.query("CREATE TABLE unexpected_private_data (id text)");
  await assert.rejects(
    readTables(source),
    hasCode("UNEXPECTED_DATABASE_SCHEMA"),
  );
});
