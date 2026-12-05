import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBackup,
  verifyRestore,
  extractBackup,
  initializeBackupKey,
} from "../server/encrypted-backup.ts";
export { createBackup, verifyRestore, extractBackup, initializeBackupKey };

async function main() {
  const [command, ...args] = process.argv.slice(2),
    allowed = new Set([
      "--directory",
      "--key-file",
      "--environment-file",
      "--database",
      "--mode",
      "--retention",
      "--bundle",
      "--destination",
    ]),
    values: Record<string, string> = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!,
      value = args[++index];
    if (!allowed.has(flag) || !value || value.startsWith("--"))
      throw new Error("备份参数格式不正确");
    values[flag] = value;
  }
  const required = (name: string) => {
    if (!values[name]) throw new Error("缺少必需的备份参数 " + name);
    return resolve(values[name]);
  };
  const keyFile = required("--key-file");
  if (command === "init-key") {
    console.log(JSON.stringify(await initializeBackupKey(keyFile)));
    return;
  }
  if (command === "extract") {
    console.log(
      JSON.stringify(
        await extractBackup({
          bundlePath: required("--bundle"),
          keyFile,
          destination: required("--destination"),
        }),
      ),
    );
    return;
  }
  const mode = values["--mode"] || "native";
  if (!["native", "connection"].includes(mode))
    throw new Error("备份模式只支持 native 或 connection");
  const database = values["--database"];
  if (!database) throw new Error("请用 --database 明确数据库名称");
  const connection = {
    database,
    mode: mode as "native" | "connection",
    ...(mode === "connection" ? { databaseUrl: process.env.DATABASE_URL } : {}),
  };
  if (command === "create")
    console.log(
      JSON.stringify(
        await createBackup({
          ...connection,
          directory: required("--directory"),
          environmentFile: required("--environment-file"),
          keyFile,
          retention: Number(values["--retention"] || 14),
        }),
      ),
    );
  else if (command === "verify")
    console.log(
      JSON.stringify(
        await verifyRestore({
          ...connection,
          bundlePath: required("--bundle"),
          keyFile,
        }),
      ),
    );
  else
    throw new Error(
      "命令只支持 init-key/create/verify/extract；不自动读取任何开发环境文件",
    );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  void main().catch(() => {
    console.error(
      "加密备份操作失败；原数据库未被恢复覆盖，请检查私有配置、路径权限和 PostgreSQL 工具。",
    );
    process.exitCode = 1;
  });
