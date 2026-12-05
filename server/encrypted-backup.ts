import { createReadStream } from "node:fs";
import {
  mkdir,
  lstat,
  chmod,
  open,
  readFile,
  readdir,
  unlink,
  rmdir,
  mkdtemp,
  link,
} from "node:fs/promises";
import {
  resolve,
  join,
  dirname,
  basename,
  relative,
  isAbsolute,
} from "node:path";
import { tmpdir } from "node:os";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import {
  encryptBackup,
  decryptBackup,
  parseBackupKey,
  newBackupKey,
} from "./backup-crypto.ts";
import {
  pgTools,
  assertRestoreDatabaseName,
  restoreDatabaseName,
  sqlLiteral,
  sqlIdentifier,
  type PgBackupConnection,
} from "./backup-postgres.ts";
import { createAiSettings } from "./ai-settings.ts";
import type { Database } from "./db.ts";

const bundlePattern = /^zhixu_backup_\d{8}T\d{6}Z_[a-f0-9]{32}$/;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
type CryptoFile = {
  sha256: string;
  plaintextSha256: string;
  bytes: number;
  plaintextBytes: number;
};
type Column = {
  name: string;
  type: string;
  nullable: boolean;
  defaultHash: string | null;
};
type Table = {
  name: string;
  columns: Column[];
  rows: string;
  sha256: string;
  bytes: number;
};
export interface BackupManifest {
  version: 1;
  bundleId: string;
  createdAt: string;
  database: string;
  serverVersion: string;
  schema: "public";
  retention: number;
  databaseFile: CryptoFile;
  environmentFile: CryptoFile;
  tables: Table[];
  content: {
    release: string | null;
    bankVersion: string | null;
    questionCount: number;
  };
}
const privateMode = async (path: string, directory = false) => {
  const stat = await lstat(path);
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile())
  )
    throw new Error("备份路径必须为真实的私有文件或目录");
  if (
    process.platform !== "win32" &&
    ((stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid()))
  )
    throw new Error("备份文件和目录必须仅当前操作用户可访问");
  return stat;
};
async function privateDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error("备份目录需要绝对路径");
  await mkdir(path, { recursive: true, mode: 0o700 });
  await privateMode(path, true);
  return resolve(path);
}
async function writeExclusive(path: string, text: string) {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
function childPath(root: string, name: string) {
  const path = resolve(root, name),
    rel = relative(resolve(root), path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel))
    throw new Error("备份子路径超出私有目录");
  return path;
}
async function removeCreated(root: string, names: string[]) {
  for (const name of names) {
    const path = childPath(root, name);
    const stat = await lstat(path).catch(() => undefined);
    if (stat && !stat.isSymbolicLink() && stat.isFile()) await unlink(path);
  }
}
export async function initializeBackupKey(file: string) {
  if (!isAbsolute(file)) throw new Error("密钥文件需要绝对路径");
  await privateDirectory(dirname(file));
  await writeExclusive(file, newBackupKey());
  return { created: true };
}
async function key(file: string) {
  const metadata = await privateMode(file);
  if (metadata.size > 128) throw new Error("备份加密密钥格式不正确");
  return parseBackupKey(await readFile(file, "utf8"));
}
function checkRetention(count: number) {
  if (!Number.isInteger(count) || count < 1 || count > 365)
    throw new Error("加密备份保留份数须在1至365之间");
}
async function measuredEncryption(
  input: AsyncIterable<Uint8Array>,
  output: string,
  secret: Buffer,
  aad: string,
): Promise<CryptoFile> {
  let plaintextBytes = 0;
  async function* measured() {
    for await (const part of input) {
      plaintextBytes += part.byteLength;
      yield part;
    }
  }
  return {
    ...(await encryptBackup(measured(), output, secret, aad)),
    plaintextBytes,
  };
}
const metadataQuery = `SELECT COALESCE(json_agg(t ORDER BY t.name),'[]'::json) FROM (SELECT c.relname AS name,(SELECT json_agg(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),'nullable',NOT a.attnotnull,'defaultExpression',pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')) t;`;
async function tableMetadata(
  control: Awaited<ReturnType<ReturnType<typeof pgTools>["controller"]>>,
) {
  const values = await control.json<any[]>(metadataQuery);
  if (values.length > 1000) throw new Error("备份表数量超过支持范围");
  const result: Array<{ name: string; columns: Column[]; rows: string }> = [];
  for (const value of values) {
    const rows = await control.json<string>(
      `SELECT to_json(count(*)::text) FROM public.${sqlIdentifier(value.name)};`,
    );
    result.push({
      name: value.name,
      columns: (value.columns || []).map((column: any) => ({
        name: column.name,
        type: column.type,
        nullable: column.nullable,
        defaultHash:
          column.defaultExpression === null
            ? null
            : sha(column.defaultExpression),
      })),
      rows,
    });
  }
  return result;
}
async function contentMetadata(
  control: Awaited<ReturnType<ReturnType<typeof pgTools>["controller"]>>,
  hasReleases: boolean,
) {
  if (!hasReleases)
    return { release: null, bankVersion: null, questionCount: 0 };
  return await control.json<{
    release: string | null;
    bankVersion: string | null;
    questionCount: number;
  }>(
    `SELECT COALESCE((SELECT json_build_object('release',id::text,'bankVersion',bank->>'version','questionCount',jsonb_array_length(bank->'questions')) FROM releases ORDER BY id DESC LIMIT 1),json_build_object('release',null,'bankVersion',null,'questionCount',0));`,
  );
}
async function signedManifest(bundle: string, secret: Buffer) {
  await privateMode(bundle, true);
  if (!bundlePattern.test(basename(bundle)))
    throw new Error("加密备份目录名称无效");
  const manifestPath = childPath(bundle, "manifest.json"),
    completePath = childPath(bundle, "complete.json");
  await privateMode(manifestPath);
  await privateMode(completePath);
  const serialized = await readFile(manifestPath, "utf8"),
    complete = JSON.parse(await readFile(completePath, "utf8"));
  const expected = createHmac("sha256", secret).update(serialized).digest(),
    actual = Buffer.from(String(complete.manifestHmac || ""), "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new Error("备份清单认证失败");
  const manifest: BackupManifest = JSON.parse(serialized);
  if (
    manifest.version !== 1 ||
    manifest.bundleId !== complete.bundleId ||
    basename(bundle).split("_").at(-1) !== manifest.bundleId ||
    manifest.schema !== "public" ||
    !Array.isArray(manifest.tables) ||
    manifest.tables.length > 1000
  )
    throw new Error("备份清单格式不正确");
  checkRetention(manifest.retention);
  return manifest;
}
export async function createBackup(
  options: PgBackupConnection & {
    directory: string;
    keyFile: string;
    environmentFile: string;
    retention?: number;
    onSnapshot?: () => Promise<void>;
  },
) {
  const started = Date.now(),
    retention = options.retention ?? 14;
  checkRetention(retention);
  const root = await privateDirectory(options.directory),
    secret = await key(options.keyFile);
  const envMetadata = await privateMode(options.environmentFile);
  if (envMetadata.size > 1048576) throw new Error("私有环境配置超过1 MiB上限");
  const tools = pgTools(options),
    bundleId = randomUUID().replaceAll("-", ""),
    createdAt = new Date().toISOString(),
    stamp = createdAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z"),
    bundleName = `zhixu_backup_${stamp}_${bundleId}`,
    bundlePath = childPath(root, bundleName);
  await mkdir(bundlePath, { mode: 0o700 });
  let completed = false,
    control: Awaited<ReturnType<typeof tools.controller>> | undefined;
  try {
    control = await tools.controller();
    await control.query(
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SET LOCAL TIME ZONE 'UTC';SET LOCAL datestyle='ISO, YMD';SET LOCAL extra_float_digits=3;",
    );
    const snapshot = await control.json<string>(
      "SELECT to_json(pg_export_snapshot());",
    );
    if (!/^[A-Fa-f0-9]+-[A-Fa-f0-9]+-[0-9]+$/.test(snapshot))
      throw new Error("PostgreSQL 导出快照无效");
    const serverVersion = await control.json<string>(
      "SELECT to_json(current_setting('server_version'));",
    );
    const metadata = await tableMetadata(control),
      content = await contentMetadata(
        control,
        metadata.some((table) => table.name === "releases"),
      );
    await options.onSnapshot?.();
    const dumping = tools.command("pg_dump", [
      "--format=custom",
      "--no-owner",
      "--no-privileges",
      "--snapshot=" + snapshot,
    ]);
    dumping.child.stdin.end();
    let databaseFile: CryptoFile;
    try {
      databaseFile = await measuredEncryption(
        dumping.child.stdout,
        childPath(bundlePath, "database.enc"),
        secret,
        bundleId + ":database",
      );
      await dumping.done;
    } catch (error) {
      dumping.child.kill();
      await dumping.done.catch(() => {});
      throw error;
    }
    const environmentFile = await measuredEncryption(
      createReadStream(options.environmentFile),
      childPath(bundlePath, "environment.enc"),
      secret,
      bundleId + ":environment",
    );
    const tables: Table[] = [];
    for (const table of metadata)
      tables.push({ ...table, ...(await tools.rowHash(table.name, snapshot)) });
    const manifest: BackupManifest = {
      version: 1,
      bundleId,
      createdAt,
      database: options.database,
      serverVersion,
      schema: "public",
      retention,
      databaseFile,
      environmentFile,
      tables,
      content,
    };
    const serialized = JSON.stringify(manifest, null, 2);
    await writeExclusive(childPath(bundlePath, "manifest.json"), serialized);
    const complete = JSON.stringify({
      version: 1,
      bundleId,
      manifestHmac: createHmac("sha256", secret)
        .update(serialized)
        .digest("hex"),
    });
    await writeExclusive(childPath(bundlePath, "complete.partial"), complete);
    await link(
      childPath(bundlePath, "complete.partial"),
      childPath(bundlePath, "complete.json"),
    );
    await unlink(childPath(bundlePath, "complete.partial"));
    completed = true;
    return {
      bundleName,
      bundlePath,
      createdAt,
      seconds: (Date.now() - started) / 1000,
      tableCount: tables.length,
      questionCount: content.questionCount,
      bankVersion: content.bankVersion,
    };
  } finally {
    try {
      await control?.close();
    } finally {
      if (!completed) {
        await removeCreated(bundlePath, [
          "database.enc",
          "environment.enc",
          "manifest.json",
          "complete.partial",
          "complete.json",
        ]);
        await rmdir(bundlePath).catch(() => {});
      }
    }
  }
}
/** Only recognized, fully restored bundles with exactly our own private files are eligible. */
export async function pruneEncryptedBackups(
  root: string,
  secret: Buffer,
  retention = 14,
) {
  checkRetention(retention);
  await privateMode(root, true);
  const candidates: Array<{ name: string; createdAt: string }> = [];
  const expected = [
    "complete.json",
    "database.enc",
    "environment.enc",
    "manifest.json",
    "restore.json",
  ].sort();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      !bundlePattern.test(entry.name)
    )
      continue;
    const path = childPath(root, entry.name);
    try {
      const manifest = await signedManifest(path, secret),
        files = (await readdir(path)).sort();
      if (JSON.stringify(files) !== JSON.stringify(expected)) continue;
      for (const file of files) await privateMode(childPath(path, file));
      const verified = JSON.parse(
        await readFile(childPath(path, "restore.json"), "utf8"),
      );
      if (
        verified.status !== "verified" ||
        verified.bundleId !== manifest.bundleId
      )
        continue;
      candidates.push({ name: entry.name, createdAt: manifest.createdAt });
    } catch {
      continue;
    }
  }
  candidates.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name),
  );
  let removed = 0;
  for (const candidate of candidates.slice(retention)) {
    const path = childPath(root, candidate.name);
    await removeCreated(path, expected);
    await rmdir(path);
    removed++;
  }
  return { removed };
}
export async function extractBackup(options: {
  bundlePath: string;
  keyFile: string;
  destination: string;
}) {
  const secret = await key(options.keyFile),
    bundle = resolve(options.bundlePath),
    manifest = await signedManifest(bundle, secret);
  if (!isAbsolute(options.destination))
    throw new Error("恢复提取目录需要显式绝对路径");
  await privateMode(dirname(options.destination), true);
  const destination = resolve(options.destination);
  await mkdir(destination, { mode: 0o700 });
  let completed = false;
  try {
    await decryptBackup(
      childPath(bundle, "database.enc"),
      childPath(destination, "database.dump"),
      secret,
      manifest.bundleId + ":database",
      manifest.databaseFile,
    );
    await decryptBackup(
      childPath(bundle, "environment.enc"),
      childPath(destination, "environment.private"),
      secret,
      manifest.bundleId + ":environment",
      manifest.environmentFile,
    );
    await writeExclusive(
      childPath(destination, "manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    completed = true;
    return {
      destination,
      files: ["database.dump", "environment.private", "manifest.json"],
      database: manifest.database,
      createdAt: manifest.createdAt,
    };
  } finally {
    if (!completed) {
      await removeCreated(destination, [
        "database.dump",
        "environment.private",
        "manifest.json",
      ]);
      await rmdir(destination).catch(() => {});
    }
  }
}
export async function verifyRestore(
  options: PgBackupConnection & { bundlePath: string; keyFile: string },
) {
  const started = Date.now(),
    secret = await key(options.keyFile),
    bundle = resolve(options.bundlePath),
    manifest = await signedManifest(bundle, secret),
    tools = pgTools(options),
    clone = restoreDatabaseName();
  assertRestoreDatabaseName(clone);
  if (clone === options.database) throw new Error("恢复演练不能使用源数据库");
  const temporary = await mkdtemp(join(tmpdir(), "zhixu_restore_plain_"));
  await chmod(temporary, 0o700);
  let created = false,
    verified = false,
    personalKeysVerified = 0,
    sessionsRevoked = 0,
    recoveryCodesRevoked = 0,
    tasksQuarantined = 0,
    cloneDropped = false;
  try {
    await decryptBackup(
      childPath(bundle, "database.enc"),
      childPath(temporary, "database.dump"),
      secret,
      manifest.bundleId + ":database",
      manifest.databaseFile,
    );
    await decryptBackup(
      childPath(bundle, "environment.enc"),
      childPath(temporary, "environment.private"),
      secret,
      manifest.bundleId + ":environment",
      manifest.environmentFile,
    );
    await tools.execute("SELECT 1;", "postgres");
    const creating = tools.command(
      "createdb",
      ["--maintenance-db=postgres", clone],
      "postgres",
    );
    creating.child.stdin.end();
    creating.child.stdout.resume();
    await creating.done;
    created = true;
    const restoring = tools.command(
      "pg_restore",
      ["--exit-on-error", "--no-owner", "--no-privileges", "--dbname=" + clone],
      clone,
    );
    const input = createReadStream(childPath(temporary, "database.dump"));
    input.pipe(restoring.child.stdin);
    restoring.child.stdout.resume();
    try {
      await restoring.done;
    } finally {
      input.destroy();
    }
    const control = await tools.controller(clone);
    try {
      await control.query(
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SET LOCAL TIME ZONE 'UTC';SET LOCAL datestyle='ISO, YMD';SET LOCAL extra_float_digits=3;",
      );
      const snapshot = await control.json<string>(
          "SELECT to_json(pg_export_snapshot());",
        ),
        metadata = await tableMetadata(control);
      if (metadata.length !== manifest.tables.length)
        throw new Error("恢复演练表数量不一致");
      for (const expected of manifest.tables) {
        const actual = metadata.find((table) => table.name === expected.name);
        if (
          !actual ||
          JSON.stringify(actual.columns) !== JSON.stringify(expected.columns) ||
          actual.rows !== expected.rows
        )
          throw new Error("恢复演练表结构或行数不一致");
        const full = await tools.rowHash(expected.name, snapshot, clone);
        if (full.sha256 !== expected.sha256 || full.bytes !== expected.bytes)
          throw new Error("恢复演练完整行校验失败");
      }
      const content = await contentMetadata(
        control,
        metadata.some((table) => table.name === "releases"),
      );
      if (JSON.stringify(content) !== JSON.stringify(manifest.content))
        throw new Error("恢复演练题库版本或题目数量不一致");
      if (metadata.some((table) => table.name === "users"))
        await control.json(
          "SELECT to_json(count(*)::text) FROM users WHERE id IS NOT NULL AND password IS NOT NULL;",
        );
    } finally {
      await control.close();
    }
    const env = parseEnv(
      await readFile(childPath(temporary, "environment.private"), "utf8"),
    );
    if (manifest.tables.some((table) => table.name === "user_ai_settings")) {
      const reading = tools.psql(
          'SELECT row_to_json(t)::text FROM user_ai_settings t ORDER BY owner COLLATE "C";',
          clone,
        ),
        lines = createInterface({ input: reading.child.stdout });
      try {
        for await (const line of lines) {
          if (!line) continue;
          const row = JSON.parse(line);
          let decrypted = false;
          const fakeDb: Database = {
            query: async (_sql, params) => ({
              rows: params?.[0] === row.owner ? [row] : [],
            }),
            transaction: async (fn) => fn(fakeDb),
            close: async () => {},
          };
          const settings = createAiSettings({
            db: fakeDb,
            encryptionKey: env.AI_CONFIG_ENCRYPTION_KEY,
            allowPrivateUrls: env.AI_ALLOW_PRIVATE_URLS === "true",
            dailyTokens: 0,
            providerFactory: (config) => {
              if (!config.apiKey) throw new Error("个人 Key 解密结果为空");
              decrypted = true;
              return async () => {
                throw new Error("恢复演练禁止模型调用");
              };
            },
          });
          await settings.capture(row.owner);
          if (!decrypted) throw new Error("恢复演练个人 Key 未成功解密");
          personalKeysVerified++;
        }
      } finally {
        lines.close();
        reading.child.stdout.resume();
        await reading.done;
      }
    }
    if (manifest.tables.some((table) => table.name === "sessions")) {
      sessionsRevoked = Number(
        await tools.json<string>(
          "SELECT to_json(count(*)::text) FROM sessions;",
          clone,
        ),
      );
      await tools.execute("DELETE FROM sessions;", clone);
    }
    if (
      manifest.tables.some((table) => table.name === "account_recovery_codes")
    ) {
      recoveryCodesRevoked = Number(
        await tools.json<string>(
          "SELECT to_json(count(*)::text) FROM account_recovery_codes;",
          clone,
        ),
      );
      await tools.execute("DELETE FROM account_recovery_codes;", clone);
    }
    if (manifest.tables.some((table) => table.name === "runs"))
      tasksQuarantined = Number(
        await tools.json<string>(
          "WITH changed AS (UPDATE runs SET status='outcome_unknown',fence=fence+1,lease_until=NULL,error='从备份恢复：执行结果与用量待核实，禁止自动重发',updated_at=now() WHERE status IN ('queued','running') RETURNING id) SELECT to_json(count(*)::text) FROM changed;",
          clone,
        ),
      );
    verified = true;
  } finally {
    try {
      if (created) {
        assertRestoreDatabaseName(clone);
        await tools.execute(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${sqlLiteral(clone)} AND pid<>pg_backend_pid();`,
          "postgres",
        );
        const dropping = tools.command(
          "dropdb",
          ["--maintenance-db=postgres", "--force", clone],
          "postgres",
        );
        dropping.child.stdin.end();
        dropping.child.stdout.resume();
        await dropping.done;
        cloneDropped = true;
      }
    } finally {
      await removeCreated(temporary, ["database.dump", "environment.private"]);
      await rmdir(temporary);
    }
  }
  if (!verified || !cloneDropped)
    throw new Error("恢复演练未完成或隔离库未清理");
  const result = {
    checkedAt: new Date().toISOString(),
    status: "verified" as const,
    seconds: (Date.now() - started) / 1000,
    originalTablesVerified: manifest.tables.length,
    personalKeysVerified,
    sessionsRevoked,
    recoveryCodesRevoked,
    tasksQuarantined,
    reservationPolicy: "retained" as const,
    cloneDropped: true as const,
  };
  const restorePath = childPath(bundle, "restore.json");
  if (!(await lstat(restorePath).catch(() => undefined)))
    await writeExclusive(
      restorePath,
      JSON.stringify({ ...result, bundleId: manifest.bundleId }),
    );
  await pruneEncryptedBackups(dirname(bundle), secret, manifest.retention);
  return result;
}
