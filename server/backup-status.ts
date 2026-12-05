import { lstat, readFile } from "node:fs/promises";
import { z } from "zod";
import type { BackupStatus } from "../packages/contracts/backup.ts";
const timestamp = z.string().datetime({ offset: true });
const schema = z.object({
  version: z.literal(1),
  mode: z.literal("same-server"),
  state: z.enum(["running", "succeeded", "failed"]),
  lastStartedAt: timestamp.optional(),
  lastSuccessAt: timestamp.optional(),
  lastFailureAt: timestamp.optional(),
  lastError: z.string().max(500).optional(),
  latestBundleName: z
    .string()
    .max(160)
    .regex(/^zhixu_backup_\d{8}T\d{6}Z_[a-f0-9]{32}$/)
    .optional(),
  retention: z.number().int().min(1).max(365).optional(),
  restore: z
    .object({
      checkedAt: timestamp,
      status: z.enum(["verified", "failed"]),
      seconds: z.number().nonnegative().max(86400),
      originalTablesVerified: z.number().int().nonnegative(),
      personalKeysVerified: z.number().int().nonnegative(),
    })
    .optional(),
});
export async function readBackupStatus(
  path?: string,
  now = Date.now(),
): Promise<BackupStatus> {
  if (!path)
    return {
      configured: false,
      mode: "same-server",
      state: "not_configured",
      stale: false,
    };
  try {
    const meta = await lstat(path);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 65536)
      throw new Error("Invalid status file");
    const parsed = schema.parse(JSON.parse(await readFile(path, "utf8")));
    const { version: _, ...safe } = parsed;
    const stale =
      !!(
        safe.lastSuccessAt &&
        now - Date.parse(safe.lastSuccessAt) > 36 * 3600_000
      ) ||
      !!(
        safe.state === "running" &&
        safe.lastStartedAt &&
        now - Date.parse(safe.lastStartedAt) > 30 * 60_000
      );
    return { configured: true, ...safe, stale };
  } catch (cause: any) {
    if (cause?.code === "ENOENT")
      return {
        configured: true,
        mode: "same-server",
        state: "unverified",
        stale: false,
      };
    return {
      configured: true,
      mode: "same-server",
      state: "failed",
      lastError: "备份状态无法读取，请检查备份任务日志。",
      stale: true,
    };
  }
}
