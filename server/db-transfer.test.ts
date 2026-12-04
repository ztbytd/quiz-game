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
  version: 2,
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

test("v2 transfers personal AI ciphertext unchanged and decrypts with the separately retained key", async (t) => {
  const source = await fixture(t);
  await addUser(source);
  await source.query(
    "INSERT INTO conversations(id,owner,title,mode) VALUES('conversation','learner','学习','chat')",
  );
  await source.query(
    "INSERT INTO messages(id,conversation_id,role,text) VALUES('message','conversation','user','解释闭包')",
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
  assert.equal(envelope.payload.version, 2);
  assert.equal(JSON.stringify(envelope).includes(apiKey), false);
  assert.equal(JSON.stringify(envelope).includes(encryptionKey), false);

  const target = await fixture(t, false);
  const restored = await restoreIntoEmpty(target, validateEnvelope(envelope));
  assert.equal(restored.tableCounts.user_ai_settings, 1);
  assert.equal(restored.latestPublicQuestions, 1);
  const restoredTables = await readTables(target);
  assert.deepEqual(restoredTables, tables);
  assert.deepEqual(restoredTables.user_ai_settings[0], originalSettings);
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
  const legacy = envelopeFor({ ...payloadFor(legacyTables), version: 1 });
  const unchanged = JSON.stringify(legacy);
  const normalized = validateEnvelope(legacy);
  assert.equal(normalized.version, 2);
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
