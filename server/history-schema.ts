import type { Sql } from "./db.ts";

/** Sequence state is auxiliary metadata; imports must advance it after explicit values. */
export async function repairHistorySequence(tx: Sql) {
  const maximum = BigInt(
    (
      await tx.query(
        "SELECT coalesce(max(sequence),0)::text AS value FROM messages",
      )
    ).rows[0].value,
  );
  const state = (
    await tx.query(
      "SELECT last_value::text AS value,is_called FROM conversation_message_sequence",
    )
  ).rows[0];
  const next = BigInt(state.value) + (state.is_called ? 1n : 0n);
  if (maximum >= 9223372036854775807n)
    throw new Error("Message sequence exhausted");
  if (next <= maximum)
    await tx.query(
      `ALTER SEQUENCE conversation_message_sequence RESTART WITH ${maximum + 1n}`,
    );
}

/** Additive migration. The triggers also protect history cursors during code rollback. */
export async function migrateHistory(tx: Sql) {
  await tx.query(
    `CREATE TABLE IF NOT EXISTS conversation_catalogs (
      owner text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      revision bigint NOT NULL DEFAULT 0,
      generation text NOT NULL DEFAULT md5(random()::text || clock_timestamp()::text)
    )`,
  );
  await tx.query(
    "CREATE SEQUENCE IF NOT EXISTS conversation_message_sequence AS bigint",
  );
  await tx.query(
    "ALTER TABLE messages ADD COLUMN IF NOT EXISTS sequence bigint",
  );
  await tx.query(
    `WITH missing AS (
      SELECT id,row_number() OVER (ORDER BY created_at,id COLLATE "C") AS ordinal
      FROM messages WHERE sequence IS NULL
    ), boundary AS (SELECT coalesce(max(sequence),0) AS maximum FROM messages)
    UPDATE messages m SET sequence=missing.ordinal+boundary.maximum
    FROM missing,boundary WHERE m.id=missing.id`,
  );
  await repairHistorySequence(tx);
  await tx.query(
    "ALTER TABLE messages ALTER COLUMN sequence SET DEFAULT nextval('conversation_message_sequence')",
  );
  await tx.query("ALTER TABLE messages ALTER COLUMN sequence SET NOT NULL");
  await tx.query(
    "ALTER SEQUENCE conversation_message_sequence OWNED BY messages.sequence",
  );
  await tx.query(
    "CREATE UNIQUE INDEX IF NOT EXISTS messages_sequence_unique ON messages(sequence)",
  );
  await tx.query(
    "CREATE INDEX IF NOT EXISTS messages_history_order ON messages(conversation_id,sequence)",
  );
  await tx.query(
    'CREATE INDEX IF NOT EXISTS conversations_history_order ON conversations(owner,updated_at DESC,id COLLATE "C" DESC)',
  );
  await tx.query(
    "INSERT INTO conversation_catalogs(owner) SELECT id FROM users ON CONFLICT(owner) DO NOTHING",
  );
  await tx.query(
    `CREATE OR REPLACE FUNCTION zhixu_history_touch(p_owner text) RETURNS void
    LANGUAGE plpgsql AS $$ BEGIN
      IF p_owner IS NOT NULL THEN
        INSERT INTO conversation_catalogs(owner,revision) VALUES(p_owner,1)
        ON CONFLICT(owner) DO UPDATE SET revision=conversation_catalogs.revision+1;
      END IF;
    END $$`,
  );
  await tx.query(
    `CREATE OR REPLACE FUNCTION zhixu_conversation_history_changed() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN
      IF TG_OP='DELETE' THEN
        PERFORM zhixu_history_touch(OLD.owner);
        RETURN OLD;
      ELSIF TG_OP='UPDATE' THEN
        IF OLD.owner IS DISTINCT FROM NEW.owner THEN
          PERFORM zhixu_history_touch(OLD.owner);
        END IF;
        IF OLD.owner IS DISTINCT FROM NEW.owner OR OLD.title IS DISTINCT FROM NEW.title
          OR OLD.updated_at IS DISTINCT FROM NEW.updated_at OR OLD.mode IS DISTINCT FROM NEW.mode
          OR OLD.context IS DISTINCT FROM NEW.context THEN
          PERFORM zhixu_history_touch(NEW.owner);
        END IF;
        RETURN NEW;
      ELSE
        PERFORM zhixu_history_touch(NEW.owner);
        RETURN NEW;
      END IF;
    END $$`,
  );
  await tx.query(
    `CREATE OR REPLACE FUNCTION zhixu_message_history_changed() RETURNS trigger
    LANGUAGE plpgsql AS $$ DECLARE previous_owner text; next_owner text; BEGIN
      IF TG_OP<>'INSERT' THEN
        SELECT owner INTO previous_owner FROM conversations WHERE id=OLD.conversation_id;
      END IF;
      IF TG_OP<>'DELETE' THEN
        SELECT owner INTO next_owner FROM conversations WHERE id=NEW.conversation_id;
      END IF;
      IF TG_OP='UPDATE' AND OLD.conversation_id IS NOT DISTINCT FROM NEW.conversation_id
        AND OLD.text IS NOT DISTINCT FROM NEW.text AND OLD.role IS NOT DISTINCT FROM NEW.role
        AND OLD.result IS NOT DISTINCT FROM NEW.result THEN
        RETURN NEW;
      END IF;
      IF previous_owner IS NOT NULL THEN PERFORM zhixu_history_touch(previous_owner); END IF;
      IF next_owner IS NOT NULL AND next_owner IS DISTINCT FROM previous_owner THEN
        PERFORM zhixu_history_touch(next_owner);
      END IF;
      IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END $$`,
  );
  await tx.query(
    "DROP TRIGGER IF EXISTS zhixu_conversation_catalog_changed ON conversations",
  );
  await tx.query(
    `CREATE TRIGGER zhixu_conversation_catalog_changed AFTER INSERT OR UPDATE OR DELETE
      ON conversations FOR EACH ROW EXECUTE FUNCTION zhixu_conversation_history_changed()`,
  );
  await tx.query(
    "DROP TRIGGER IF EXISTS zhixu_message_catalog_changed ON messages",
  );
  await tx.query(
    `CREATE TRIGGER zhixu_message_catalog_changed AFTER INSERT OR UPDATE OR DELETE
      ON messages FOR EACH ROW EXECUTE FUNCTION zhixu_message_history_changed()`,
  );
}
