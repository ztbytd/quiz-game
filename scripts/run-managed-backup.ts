import { randomUUID } from "node:crypto";
import { chmod, chown, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { createBackup, verifyRestore } from "../server/encrypted-backup.ts";
import { readBackupStatus } from "../server/backup-status.ts";
import type { BackupStatus } from "../packages/contracts/backup.ts";

// systemd runs this once per timer activation. Only root may write the status
// directory, whose group is allowed to read the published, sanitized record.
async function main() {
  const statusFile =
    process.env.BACKUP_STATUS_FILE || "/var/lib/zhixu-status/backup.json";
  const directory =
    process.env.ZHIXU_BACKUP_DIRECTORY || "/var/backups/zhixu/encrypted";
  const keyFile =
    process.env.ZHIXU_BACKUP_KEY_FILE || "/etc/zhixu/backup-keys/backup.key";
  const environmentFile =
    process.env.ZHIXU_BACKUP_ENV_FILE || "/etc/zhixu/quiz.env";
  const database = process.env.ZHIXU_BACKUP_DATABASE || "zhixu";
  const retention = Number(process.env.ZHIXU_BACKUP_RETENTION || 14);
  if (process.getuid?.() !== 0 || !isAbsolute(statusFile))
    throw Error("需要 root 和绝对状态文件路径");
  const dir = await lstat(dirname(statusFile));
  if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022) !== 0)
    throw Error("备份状态目录权限不正确");
  const previous = await readBackupStatus(statusFile);
  const status: Omit<BackupStatus, "stale" | "configured"> = {
    mode: "same-server",
    state: "running",
    lastStartedAt: new Date().toISOString(),
    lastFailureAt: previous.lastFailureAt,
    lastSuccessAt: previous.lastSuccessAt,
    latestBundleName: previous.latestBundleName,
    restore: previous.restore,
    retention,
  };
  async function publish() {
    const temporary = statusFile + "." + randomUUID();
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify({ version: 1, ...status }) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
      await chown(temporary, 0, dir.gid);
      await chmod(temporary, 0o640);
      await rename(temporary, statusFile);
    } finally {
      await unlink(temporary).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  await publish();
  let phase = "备份创建失败，请检查磁盘空间、文件权限和 PostgreSQL 服务。";
  try {
    const backup = await createBackup({
      database,
      directory,
      keyFile,
      environmentFile,
      retention,
      mode: "native",
    });
    phase = "隔离恢复演练失败，请检查备份、密钥和 PostgreSQL 工具。";
    const result = await verifyRestore({
      database,
      keyFile,
      bundlePath: backup.bundlePath,
      mode: "native",
    });
    status.restore = {
      checkedAt: result.checkedAt,
      status: "verified",
      seconds: result.seconds,
      originalTablesVerified: result.originalTablesVerified,
      personalKeysVerified: result.personalKeysVerified,
    };
    status.lastSuccessAt = result.checkedAt;
    status.latestBundleName = backup.bundleName;
    status.state = "succeeded";
    await publish();
    console.log(
      JSON.stringify({
        bundle: backup.bundleName,
        tables: backup.tableCount,
        questions: backup.questionCount,
        backupSeconds: backup.seconds,
        restoreSeconds: result.seconds,
        cloneDropped: result.cloneDropped,
      }),
    );
  } catch {
    status.state = "failed";
    status.lastFailureAt = new Date().toISOString();
    status.lastError = phase;
    await publish();
    throw Error(phase);
  }
}
main().catch(() => {
  console.error("服务器备份未完成。请检查维护页和服务配置。");
  process.exitCode = 1;
});
