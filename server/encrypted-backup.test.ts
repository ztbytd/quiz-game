import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import {
  mkdtemp,
  writeFile,
  readFile,
  readdir,
  rm,
  mkdir,
  symlink,
  lstat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, relative, isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { encryptBackup } from "./backup-crypto.ts";
import {
  initializeBackupKey,
  extractBackup,
  pruneEncryptedBackups,
  type BackupManifest,
} from "./encrypted-backup.ts";
import {
  assertRestoreDatabaseName,
  restoreDatabaseName,
} from "./backup-postgres.ts";

async function directory(t: TestContext) {
  const parent = resolve(tmpdir()),
    dir = await mkdtemp(join(parent, "zhixu_encrypted_cli_test_"));
  t.after(async () => {
    const rel = relative(parent, resolve(dir));
    assert.ok(
      rel.startsWith("zhixu_encrypted_cli_test_") &&
        !rel.includes("..") &&
        !isAbsolute(rel),
    );
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
async function bundle(root: string, key: Buffer, index: number, extra = false) {
  const bundleId = index.toString(16).padStart(32, "0"),
    name = `zhixu_backup_20261201T000000Z_${bundleId}`,
    path = join(root, name);
  await mkdir(path, { mode: 0o700 });
  const plain = Buffer.from("synthetic binary dump " + index),
    env = Buffer.from("SYNTHETIC_PRIVATE=fixture-value\n");
  const db = await encryptBackup(
      Readable.from([plain]),
      join(path, "database.enc"),
      key,
      bundleId + ":database",
    ),
    environment = await encryptBackup(
      Readable.from([env]),
      join(path, "environment.enc"),
      key,
      bundleId + ":environment",
    );
  const manifest: BackupManifest = {
    version: 1,
    bundleId,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(),
    database: "synthetic",
    serverVersion: "16",
    schema: "public",
    retention: 2,
    databaseFile: { ...db, plaintextBytes: plain.length },
    environmentFile: { ...environment, plaintextBytes: env.length },
    tables: [],
    content: { release: null, bankVersion: null, questionCount: 0 },
  };
  const serialized = JSON.stringify(manifest);
  await writeFile(join(path, "manifest.json"), serialized, { mode: 0o600 });
  await writeFile(
    join(path, "complete.json"),
    JSON.stringify({
      bundleId,
      manifestHmac: createHmac("sha256", key).update(serialized).digest("hex"),
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(path, "restore.json"),
    JSON.stringify({ status: "verified", bundleId }),
    { mode: 0o600 },
  );
  if (extra)
    await writeFile(join(path, "unknown.keep"), "untouched", { mode: 0o600 });
  return { path, name, plain, env };
}

test("backup key initialization writes a private key once and never overwrites or prints it", async (t) => {
  const root = await directory(t),
    file = join(root, "backup.key");
  assert.deepEqual(await initializeBackupKey(file), { created: true });
  const original = await readFile(file, "utf8");
  assert.equal(Buffer.from(original.trim(), "base64").length, 32);
  await assert.rejects(initializeBackupKey(file));
  assert.equal(await readFile(file, "utf8"), original);
  if (process.platform !== "win32")
    assert.equal((await lstat(file)).mode & 0o077, 0);
});
test("authenticated extraction creates only a new private directory and preserves existing destinations", async (t) => {
  const root = await directory(t),
    key = randomBytes(32),
    keyFile = join(root, "backup.key");
  await writeFile(keyFile, key.toString("base64"), { mode: 0o600 });
  const value = await bundle(root, key, 1),
    destination = join(root, "new-private-restore");
  const result = await extractBackup({
    bundlePath: value.path,
    keyFile,
    destination,
  });
  assert.deepEqual(result.files, [
    "database.dump",
    "environment.private",
    "manifest.json",
  ]);
  assert.deepEqual(
    await readFile(join(destination, "database.dump")),
    value.plain,
  );
  assert.deepEqual(
    await readFile(join(destination, "environment.private")),
    value.env,
  );
  await assert.rejects(
    extractBackup({ bundlePath: value.path, keyFile, destination }),
  );
  assert.deepEqual(
    await readFile(join(destination, "database.dump")),
    value.plain,
  );
});
test("tampered manifests or ciphertext never publish plaintext extraction directories", async (t) => {
  const root = await directory(t),
    key = randomBytes(32),
    keyFile = join(root, "backup.key");
  await writeFile(keyFile, key.toString("base64"), { mode: 0o600 });
  const value = await bundle(root, key, 1);
  await writeFile(join(value.path, "manifest.json"), "{}", { mode: 0o600 });
  const destination = join(root, "should-not-exist");
  await assert.rejects(
    extractBackup({ bundlePath: value.path, keyFile, destination }),
  );
  assert.equal(
    await lstat(destination).then(
      () => true,
      () => false,
    ),
    false,
  );
  const second = await bundle(root, key, 2),
    cipher = await readFile(join(second.path, "database.enc"));
  cipher[cipher.length - 1] ^= 1;
  await writeFile(join(second.path, "database.enc"), cipher);
  await assert.rejects(
    extractBackup({ bundlePath: second.path, keyFile, destination }),
  );
  assert.equal(
    await lstat(destination).then(
      () => true,
      () => false,
    ),
    false,
  );
});
test("retention removes only recognized verified bundles and preserves historical dumps, unknown files and symlinks", async (t) => {
  const root = await directory(t),
    key = randomBytes(32);
  const old = await bundle(root, key, 1),
    middle = await bundle(root, key, 2),
    latest = await bundle(root, key, 3),
    unknown = await bundle(root, key, 0, true);
  await writeFile(join(root, "historical.dump"), "keep legacy", {
    mode: 0o600,
  });
  const external = join(root, "outside");
  await mkdir(external, { mode: 0o700 });
  if (process.platform !== "win32")
    await symlink(
      external,
      join(
        root,
        "zhixu_backup_20261201T000000Z_ffffffffffffffffffffffffffffffff",
      ),
    );
  const report = await pruneEncryptedBackups(root, key, 2);
  assert.equal(report.removed, 1);
  const names = await readdir(root);
  assert.ok(!names.includes(old.name));
  for (const name of [
    middle.name,
    latest.name,
    unknown.name,
    "historical.dump",
    "outside",
  ])
    assert.ok(names.includes(name));
  assert.equal(
    await readFile(join(root, "historical.dump"), "utf8"),
    "keep legacy",
  );
});
test("restore database guard admits only generated isolated names and rejects production-looking targets", () => {
  assert.doesNotThrow(() => assertRestoreDatabaseName(restoreDatabaseName()));
  for (const name of [
    "postgres",
    "zhixu",
    "production",
    "zhixu_restore_check_",
    "zhixu_restore_check_" + "a".repeat(32) + ";DROP DATABASE prod",
  ])
    assert.throws(() => assertRestoreDatabaseName(name));
});
