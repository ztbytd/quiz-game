import { database } from "./db.ts";
import { createApp } from "./app.ts";
import { provider } from "./provider.ts";
import { existsSync } from "node:fs";
import type { ProviderConfig } from "./provider.ts";
import { tokenLimitField } from "./provider-defaults.ts";
if (existsSync("server/.env.local")) process.loadEnvFile("server/.env.local");
const prod = process.env.NODE_ENV === "production";
if (prod && !process.env.APP_ORIGIN?.startsWith("https://"))
  throw new Error("生产环境需要 HTTPS APP_ORIGIN");
const db = await database(
  process.env.DATABASE_URL,
  process.env.LOCAL_DATABASE_PATH || "server/data",
);
const defaultProviderConfig: ProviderConfig | undefined = process.env.AI_API_KEY
  ? {
      baseUrl: process.env.AI_BASE_URL || "https://api.deepseek.com/v1",
      model: process.env.AI_MODEL || "deepseek-flash",
      apiKey: process.env.AI_API_KEY,
      tokenLimitField: tokenLimitField(
        process.env.AI_BASE_URL || "https://api.deepseek.com/v1",
      ),
    }
  : undefined;
const { app } = await createApp({
  db,
  origin: process.env.APP_ORIGIN || "http://127.0.0.1:5173",
  dailyTokens: Number(process.env.AI_DAILY_TOKENS || 0),
  adminName: process.env.ADMIN_USERNAME,
  adminPassword: process.env.ADMIN_PASSWORD,
  secure: prod,
  worker: process.env.SERVICE_ROLE !== "api",
  defaultProviderConfig,
  aiConfigEncryptionKey: process.env.AI_CONFIG_ENCRYPTION_KEY,
  allowPrivateAiUrls: process.env.AI_ALLOW_PRIVATE_URLS === "true",
  complete: defaultProviderConfig ? provider(defaultProviderConfig) : undefined,
  contextInputByteLimit: Number(process.env.AI_CONTEXT_INPUT_BYTES || 49152),
  learningSyncEnabled: process.env.LEARNING_SYNC_ENABLED === "true",
  backupStatusPath: process.env.BACKUP_STATUS_FILE || undefined,
});
if (process.env.SERVICE_ROLE !== "worker")
  await app.listen({
    host: process.env.HOST || "127.0.0.1",
    port: Number(process.env.PORT || 3100),
  });
console.log(
  process.env.SERVICE_ROLE === "worker"
    ? "知序 Worker 已启动"
    : `知序 API 已启动：${process.env.HOST || "127.0.0.1"}:${process.env.PORT || 3100}`,
);
for (const event of ["SIGINT", "SIGTERM"])
  process.on(event, () => {
    void app
      .close()
      .then(() => db.close())
      .then(() => process.exit(0));
  });
