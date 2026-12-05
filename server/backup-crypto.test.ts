import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { Readable } from "node:stream";
import {
  encryptBackup,
  decryptBackup,
  newBackupKey,
  parseBackupKey,
} from "./backup-crypto.ts";

async function directory(t: TestContext) {
  const base = resolve(tmpdir()),
    path = await mkdtemp(join(base, "zhixu-backup-test-"));
  t.after(async () => {
    const rel = relative(base, resolve(path));
    assert.ok(
      rel.startsWith("zhixu-backup-test-") &&
        !rel.includes("..") &&
        !isAbsolute(rel),
    );
    await rm(path, { recursive: true, force: true });
  });
  return path;
}
test("streaming authenticated encryption preserves binary and multibyte data without plaintext artifacts", async (t) => {
  const dir = await directory(t),
    key = parseBackupKey(newBackupKey()),
    cipher = join(dir, "db.enc"),
    restored = join(dir, "db.dump");
  const content = Buffer.concat([
    Buffer.from("合成私有记录🌱\n".repeat(50000)),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  ]);
  const meta = await encryptBackup(
    Readable.from([content.subarray(0, 3), content.subarray(3)]),
    cipher,
    key,
    "bundle-a:database",
  );
  assert.equal(
    (await readFile(cipher)).includes(Buffer.from("合成私有记录")),
    false,
  );
  await decryptBackup(cipher, restored, key, "bundle-a:database", meta);
  assert.deepEqual(await readFile(restored), content);
  assert.deepEqual((await readdir(dir)).sort(), ["db.dump", "db.enc"]);
});
test("wrong key, associated bundle/role, corruption or digest cannot publish any plaintext", async (t) => {
  const dir = await directory(t),
    key = parseBackupKey(newBackupKey()),
    cipher = join(dir, "db.enc"),
    restored = join(dir, "out");
  const meta = await encryptBackup(
    Readable.from([Buffer.from("fixture-secret")]),
    cipher,
    key,
    "bundle-a:database",
  );
  for (const [selected, aad, expected] of [
    [parseBackupKey(newBackupKey()), "bundle-a:database", meta],
    [key, "bundle-a:environment", meta],
    [key, "bundle-b:database", meta],
    [key, "bundle-a:database", { ...meta, plaintextSha256: "0".repeat(64) }],
  ] as const) {
    await assert.rejects(
      decryptBackup(cipher, restored, selected, aad, expected),
    );
    assert.deepEqual(await readdir(dir), ["db.enc"]);
  }
  const bytes = await readFile(cipher);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(cipher, bytes);
  await assert.rejects(
    decryptBackup(cipher, restored, key, "bundle-a:database", meta),
  );
  assert.deepEqual(await readdir(dir), ["db.enc"]);
});
test("existing output files are never replaced and interrupted input leaves no encrypted partial", async (t) => {
  const dir = await directory(t),
    key = parseBackupKey(newBackupKey()),
    cipher = join(dir, "db.enc"),
    restored = join(dir, "out");
  const meta = await encryptBackup(
    Readable.from([Buffer.from("fixture")]),
    cipher,
    key,
    "a:database",
  );
  await writeFile(restored, "existing");
  await assert.rejects(
    encryptBackup(
      Readable.from([Buffer.from("new")]),
      cipher,
      key,
      "a:database",
    ),
  );
  await assert.rejects(
    decryptBackup(cipher, restored, key, "a:database", meta),
  );
  assert.equal(await readFile(restored, "utf8"), "existing");
  const broken = Readable.from(
    (async function* () {
      yield Buffer.from("first");
      throw new Error("interrupted");
    })(),
  );
  await assert.rejects(
    encryptBackup(broken, join(dir, "failed.enc"), key, "a:database"),
  );
  assert.deepEqual((await readdir(dir)).sort(), ["db.enc", "out"]);
});
