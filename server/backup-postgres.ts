import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";

export interface PgBackupConnection {
  database: string;
  mode?: "native" | "connection";
  databaseUrl?: string;
}
export const sqlIdentifier = (value: string) =>
  '"' + value.replaceAll('"', '""') + '"';
export const sqlLiteral = (value: string) =>
  "'" + value.replaceAll("'", "''") + "'";
export function restoreDatabaseName() {
  return "zhixu_restore_check_" + randomUUID().replaceAll("-", "");
}
export function assertRestoreDatabaseName(name: string) {
  if (!/^zhixu_restore_check_[a-f0-9]{32}$/.test(name))
    throw new Error("恢复演练只允许系统生成的隔离数据库名");
}
export function pgTools(options: PgBackupConnection) {
  if (
    !options.database ||
    options.database.length > 63 ||
    /[\u0000-\u001f]/.test(options.database)
  )
    throw new Error("需要明确的 PostgreSQL 数据库名称");
  const mode = options.mode || (options.databaseUrl ? "connection" : "native");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: process.env.HOME,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PGCLIENTENCODING: "UTF8",
    PGCONNECT_TIMEOUT: "10",
    PGAPPNAME: "zhixu-encrypted-backup",
  };
  if (mode === "connection") {
    if (!options.databaseUrl) throw new Error("连接模式需要显式数据库连接配置");
    const url = new URL(options.databaseUrl);
    if (!["postgres:", "postgresql:"].includes(url.protocol))
      throw new Error("PostgreSQL 连接协议无效");
    env.PGHOST = url.hostname;
    env.PGPORT = url.port || "5432";
    env.PGUSER = decodeURIComponent(url.username);
    env.PGPASSWORD = decodeURIComponent(url.password);
    env.PGSSLMODE = url.searchParams.get("sslmode") || "prefer";
  } else if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw new Error("原生备份模式需要 Linux root；CI 可使用显式连接模式");
  function command(tool: string, args: string[], database = options.database) {
    const selected = mode === "native" ? "runuser" : tool;
    const actual =
      mode === "native" ? ["-u", "postgres", "--", tool, ...args] : args;
    const child = spawn(selected, actual, {
      env: { ...env, PGDATABASE: database },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdin.on("error", () => {});
    child.stderr.resume();
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", () =>
        reject(new Error(`PostgreSQL ${tool} 无法启动`)),
      );
      child.once("close", (code) =>
        code === 0
          ? resolve()
          : reject(new Error(`PostgreSQL ${tool} 执行失败`)),
      );
    });
    void done.catch(() => {});
    const timeout = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
    timeout.unref();
    void done.finally(() => clearTimeout(timeout)).catch(() => {});
    return { child: child as ChildProcessWithoutNullStreams, done };
  }
  const psql = (script: string, database = options.database) => {
    const running = command(
      "psql",
      ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", script],
      database,
    );
    running.child.stdin.end();
    return running;
  };
  async function execute(script: string, database = options.database) {
    const running = psql(script, database);
    running.child.stdout.resume();
    await running.done;
  }
  async function json<T = any>(
    sql: string,
    database = options.database,
  ): Promise<T> {
    const running = psql(sql, database),
      chunks: Buffer[] = [];
    let count = 0;
    for await (const chunk of running.child.stdout) {
      count += chunk.length;
      if (count > 2 * 1024 * 1024) {
        running.child.kill();
        throw new Error("PostgreSQL 元数据超过读取上限");
      }
      chunks.push(chunk);
    }
    await running.done;
    return JSON.parse(Buffer.concat(chunks).toString("utf8").trim());
  }
  async function controller(database = options.database) {
    const running = command(
        "psql",
        ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"],
        database,
      ),
      lines = createInterface({ input: running.child.stdout });
    let pending:
        | {
            marker: string;
            resolve: (value: string[]) => void;
            reject: (error: Error) => void;
            values: string[];
            bytes: number;
          }
        | undefined,
      ended: Error | undefined;
    lines.on("line", (line) => {
      if (!pending) return;
      if (line === pending.marker) {
        const current = pending;
        pending = undefined;
        current.resolve(current.values);
      } else {
        pending.values.push(line);
        pending.bytes += Buffer.byteLength(line);
        if (pending.bytes > 2 * 1024 * 1024) {
          pending.reject(new Error("PostgreSQL 元数据超过读取上限"));
          pending = undefined;
          running.child.kill();
        }
      }
    });
    void running.done.then(
      () => {
        ended = new Error("PostgreSQL 备份控制连接已关闭");
        pending?.reject(ended);
        pending = undefined;
      },
      (error) => {
        ended = error;
        pending?.reject(error);
        pending = undefined;
      },
    );
    async function query(sql: string) {
      if (ended) throw ended;
      if (pending) throw new Error("备份控制查询不能并发");
      const marker = "ZX_BACKUP_" + randomUUID().replaceAll("-", "");
      const result = new Promise<string[]>((resolve, reject) => {
        pending = { marker, resolve, reject, values: [], bytes: 0 };
      });
      running.child.stdin.write(sql + "\n\\echo " + marker + "\n");
      return result;
    }
    return {
      query,
      json: async <T = any>(sql: string): Promise<T> =>
        JSON.parse((await query(sql)).join("\n")),
      close: async () => {
        try {
          await query("ROLLBACK;");
        } finally {
          running.child.stdin.end();
          await running.done;
          lines.close();
        }
      },
    };
  }
  async function rowHash(
    table: string,
    snapshot?: string,
    database = options.database,
  ) {
    if (snapshot && !/^[A-Fa-f0-9]+-[A-Fa-f0-9]+-[0-9]+$/.test(snapshot))
      throw new Error("PostgreSQL 快照标识无效");
    const script = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;${snapshot ? `SET TRANSACTION SNAPSHOT ${sqlLiteral(snapshot)};` : ""}SET LOCAL TIME ZONE 'UTC';SET LOCAL datestyle='ISO, YMD';SET LOCAL extra_float_digits=3;COPY (SELECT to_jsonb(t)::text FROM public.${sqlIdentifier(table)} t ORDER BY to_jsonb(t)::text COLLATE "C") TO STDOUT;COMMIT;`;
    const running = psql(script, database),
      hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of running.child.stdout) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    await running.done;
    return { sha256: hash.digest("hex"), bytes };
  }
  return { command, psql, execute, json, controller, rowHash };
}
