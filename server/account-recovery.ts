import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Database, Sql } from "./db.ts";
import { passwordHash } from "./auth-crypto.ts";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const invalidMessage = "恢复码无效或已过期，请联系部署者重新获取。";
const inputSchema = z
  .object({
    username: z.string().trim().min(1).max(80),
    code: z.string().trim().min(1).max(160),
    newPassword: z.string().min(12).max(200),
  })
  .strict();
export class RecoveryError extends Error {
  readonly statusCode = 400;
  readonly code = "RECOVERY_INVALID";
  constructor() {
    super(invalidMessage);
    this.name = "RecoveryError";
  }
}

export async function migrateRecovery(tx: Sql) {
  await tx.query(`CREATE TABLE IF NOT EXISTS account_recovery_codes (
    id text PRIMARY KEY, owner text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash text NOT NULL, attempts integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
    used_at timestamptz
  )`);
  await tx.query(
    "CREATE INDEX IF NOT EXISTS account_recovery_owner ON account_recovery_codes(owner,expires_at)",
  );
}

/** Operator-only CLI helper. The plaintext code is returned once, never stored. */
export async function issueRecoveryCode(
  db: Database,
  username: string,
  minutes = 15,
) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60)
    throw new Error("恢复码有效期须为1至60分钟");
  const codeId = randomBytes(16).toString("base64url");
  const code = `ZX-${codeId}.${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
  await db.transaction(async (tx) => {
    const user = (
      await tx.query("SELECT id FROM users WHERE username=$1 FOR UPDATE", [
        username,
      ])
    ).rows[0];
    if (!user) throw new Error("该账号不存在，请核实用户名");
    await tx.query(
      "UPDATE account_recovery_codes SET used_at=coalesce(used_at,now()) WHERE owner=$1",
      [user.id],
    );
    await tx.query(
      "INSERT INTO account_recovery_codes(id,owner,token_hash,expires_at) VALUES($1,$2,$3,$4)",
      [codeId, user.id, digest(code), expiresAt],
    );
    await tx.query(
      "INSERT INTO audits(actor,action,target,detail) VALUES('operator:recovery','account.recovery.issue',$1,$2::jsonb)",
      [user.id, JSON.stringify({ codeId, expiresAt })],
    );
  });
  return { username, code, expiresAt, maxAttempts: 5 };
}

export function createAccountRecovery(db: Database) {
  async function redeem(input: unknown) {
    const value = inputSchema.parse(input);
    const parts = /^ZX-([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(
      value.code,
    );
    if (!parts) throw new RecoveryError();
    const accepted = await db.transaction(async (tx) => {
      const hint = (
        await tx.query("SELECT owner FROM account_recovery_codes WHERE id=$1", [
          parts[1],
        ])
      ).rows[0];
      if (!hint) return false;
      // All issue/redeem/login paths lock users before creating or revoking credentials.
      const user = (
        await tx.query("SELECT id,username FROM users WHERE id=$1 FOR UPDATE", [
          hint.owner,
        ])
      ).rows[0];
      if (!user) return false;
      const record = (
        await tx.query(
          "SELECT *,expires_at>now() AS unexpired FROM account_recovery_codes WHERE id=$1 FOR UPDATE",
          [parts[1]],
        )
      ).rows[0];
      if (
        !record ||
        record.owner !== user.id ||
        record.used_at ||
        !record.unexpired ||
        record.attempts >= 5
      )
        return false;
      const supplied = Buffer.from(digest(value.code), "hex");
      const expected = /^[a-f0-9]{64}$/.test(record.token_hash)
        ? Buffer.from(record.token_hash, "hex")
        : Buffer.alloc(32);
      const matches =
        timingSafeEqual(supplied, expected) && user.username === value.username;
      if (!matches) {
        await tx.query(
          "UPDATE account_recovery_codes SET attempts=attempts+1 WHERE id=$1",
          [record.id],
        );
        return false;
      }
      await tx.query("UPDATE users SET password=$1 WHERE id=$2", [
        passwordHash(value.newPassword),
        user.id,
      ]);
      await tx.query("DELETE FROM sessions WHERE user_id=$1", [user.id]);
      await tx.query(
        "UPDATE account_recovery_codes SET used_at=coalesce(used_at,now()) WHERE owner=$1",
        [user.id],
      );
      await tx.query(
        "INSERT INTO audits(actor,action,target,detail) VALUES($1,'account.recovery.redeem',$1,$2::jsonb)",
        [user.id, JSON.stringify({ codeId: record.id })],
      );
      return true;
    });
    if (!accepted) throw new RecoveryError();
    return { ok: true };
  }
  return { redeem };
}
