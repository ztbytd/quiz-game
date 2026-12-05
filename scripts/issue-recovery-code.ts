import { existsSync } from "node:fs";
import { database, migrate } from "../server/db.ts";
import { issueRecoveryCode } from "../server/account-recovery.ts";

if (existsSync("server/.env.local")) process.loadEnvFile("server/.env.local");
const args = process.argv.slice(2);
const username = args[args.indexOf("--username") + 1];
if (!args.includes("--username") || !username || username.startsWith("--"))
  throw new Error(
    "Usage: node --env-file=/etc/zhixu/quiz.env scripts/issue-recovery-code.ts --username USER [--minutes 15]",
  );
const duration = args.includes("--minutes")
  ? Number(args[args.indexOf("--minutes") + 1])
  : 15;
const db = await database(
  process.env.DATABASE_URL,
  process.env.LOCAL_DATABASE_PATH || "server/data",
);
try {
  await migrate(db);
  console.log(JSON.stringify(await issueRecoveryCode(db, username, duration)));
} finally {
  await db.close();
}
