import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBackupStatus } from "./backup-status.ts";

test("backup status distinguishes missing records, validates real bundle names and flags stale snapshots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quiz-backup-status-")),
    path = join(dir, "backup.json");
  try {
    assert.equal((await readBackupStatus()).state, "not_configured");
    assert.equal((await readBackupStatus(path)).state, "unverified");
    const stamp = "2026-12-01T10:00:00.000Z";
    const record = {
      version: 1,
      mode: "same-server",
      state: "succeeded",
      lastSuccessAt: stamp,
      latestBundleName: "zhixu_backup_20261201T100000Z_" + "a".repeat(32),
      retention: 1,
      privateField: "internal",
    };
    await writeFile(path, JSON.stringify(record));
    const valid = await readBackupStatus(path, Date.parse(stamp));
    assert.equal(valid.latestBundleName, record.latestBundleName);
    assert.equal(valid.stale, false);
    assert.equal("privateField" in valid, false);
    assert.equal(
      (await readBackupStatus(path, Date.parse(stamp) + 37 * 3600000)).stale,
      true,
    );
    await writeFile(
      path,
      JSON.stringify({ ...record, latestBundleName: "/private/path" }),
    );
    assert.equal((await readBackupStatus(path)).state, "failed");
  } finally {
    await unlink(path).catch(() => {});
    await rmdir(dir);
  }
});
