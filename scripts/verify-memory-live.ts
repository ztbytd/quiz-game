// Real provider acceptance uses only synthetic conversation data in a disposable database.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { database } from "../server/db.ts";
import { createApp, passwordHash } from "../server/app.ts";
import {
  provider,
  type Complete,
  type ProviderConfig,
} from "../server/provider.ts";
if (existsSync("server/.env.local")) process.loadEnvFile("server/.env.local");
if (!process.env.AI_API_KEY)
  throw new Error(
    "Configure AI_API_KEY privately before running this explicit paid acceptance.",
  );
const baseUrl = process.env.AI_BASE_URL || "https://api.deepseek.com/v1";
const config: ProviderConfig = {
  baseUrl,
  model: process.env.AI_MODEL || "deepseek-flash",
  apiKey: process.env.AI_API_KEY,
  tokenLimitField:
    new URL(baseUrl).hostname === "api.openai.com"
      ? "max_completion_tokens"
      : "max_tokens",
};
const origin = "http://memory-fixture.invalid";
const db = await database(undefined, ":memory:");
const calls: any[] = [];
const real = provider(config);
const complete: Complete = async (messages, options) => {
  const entry: any = {
    structured: !!options.structured,
    maxTokens: options.maxTokens,
    inputBytes: Buffer.byteLength(JSON.stringify(messages)),
    deltas: 0,
  };
  calls.push(entry);
  const result = await real(messages, {
    ...options,
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(65000)]),
    delta: async (text) => {
      entry.deltas++;
      await options.delta?.(text);
    },
  });
  entry.tokens = result.tokens;
  return result;
};
const { app, processOne } = await createApp({
  db,
  origin,
  complete,
  defaultProviderConfig: config,
  dailyTokens: 300000,
  worker: false,
});
let cookie = "",
  csrf = "";
const report: any = {
  model: config.model,
  disposableDatabase: true,
  productionWrites: 0,
  rounds: 30,
  calls,
};
async function request(
  method: string,
  path: string,
  payload?: any,
  expected = 200,
) {
  const response = await app.inject({
    method: method as any,
    url: "/quiz/api/v1/" + path,
    headers: {
      origin,
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { "x-csrf-token": csrf } : {}),
    },
    ...(payload !== undefined ? { payload } : {}),
  });
  const body = response.json();
  assert.equal(
    response.statusCode,
    expected,
    `${method} ${path}: ${body.error || response.statusCode}`,
  );
  return { body, response };
}
try {
  await db.query(
    "INSERT INTO users(id,username,password,role) VALUES('live-memory-user','live-memory-user',$1,'learner')",
    [passwordHash("synthetic-fixture-password-123")],
  );
  const login = await request("POST", "auth/login", {
    username: "live-memory-user",
    password: "synthetic-fixture-password-123",
  });
  cookie = String(login.response.headers["set-cookie"]).split(";")[0]!;
  csrf = login.body.csrf;
  const { body: conversation } = await request("POST", "conversations", {
    title: "合成30轮记忆验收",
    mode: "chat",
  });
  const endpoint = `conversations/${conversation.id}/memory`;
  const texts = [
    "演示项目最初选择React。",
    "若未来扩大，可能需要Redis与分布式锁。",
    "更正：项目已改用Vue3，之前React描述作废；当前单机部署，不使用Redis。",
    "已记录，后续按Vue3和单机约束讨论。",
  ];
  for (let index = 1; index <= 60; index++) {
    const code = `function memoryFixtureTask${Math.ceil(index / 2)}(value: number) {\n${"  // inspect the existing callback order; preserve the project constraints.\n".repeat(24)}  return Promise.resolve(value);\n}`;
    const text =
      texts[index - 1] ||
      (index % 2
        ? `第${Math.ceil(index / 2)}轮，继续练习JavaScript事件循环与Promise，不改变项目背景。`
        : `同步代码先运行，微任务在当前任务完成后处理。\n\n\`\`\`ts\n${code}\n\`\`\``);
    await db.query(
      "INSERT INTO messages(id,conversation_id,role,text) VALUES($1,$2,$3,$4)",
      [
        "live-message-" + index,
        conversation.id,
        index % 2 ? "user" : "assistant",
        text,
      ],
    );
  }
  const { body: initial } = await request("GET", endpoint);
  const { body: saved } = await request("PUT", endpoint, {
    version: initial.version,
    fixedBackground: "这是面试演示项目，只讨论已确认的实现，使用中文回答。",
  });
  assert.equal(calls.length, 0);
  const { body: estimate } = await request("POST", endpoint + "/estimate", {
    version: saved.version,
  });
  assert.equal(calls.length, 0);
  assert.ok(estimate.callCount > 0 && estimate.callCount <= 2);
  assert.equal(estimate.coveredMessageCount, 60);
  report.estimate = {
    calls: estimate.callCount,
    estimatedTokens: estimate.estimatedTokens,
    inputBytes: estimate.inputBytes,
    coveredMessages: estimate.coveredMessageCount,
  };
  const { body: run } = await request("POST", endpoint + "/build", {
    version: saved.version,
    estimateId: estimate.id,
    key: "live-memory-build-unique",
  });
  await processOne();
  const { body: finished } = await request("GET", "runs/" + run.id);
  assert.equal(
    finished.status,
    "succeeded",
    finished.error || "Memory task did not succeed",
  );
  const memoryCalls = calls.length;
  assert.equal(memoryCalls, estimate.callCount);
  const { body: memory } = await request("GET", endpoint);
  assert.ok(memory.summary);
  report.summary = memory.summary;
  const { body: chat } = await request(
    "POST",
    `conversations/${conversation.id}/messages`,
    {
      text: "只回答当前已经确认的框架、部署方式和Redis约束，别补充未来设计。",
      action: "chat",
      key: "live-memory-chat-unique",
    },
  );
  await processOne();
  const { body: answered } = await request("GET", "runs/" + chat.id);
  assert.equal(
    answered.status,
    "succeeded",
    answered.error || "Chat did not succeed",
  );
  const answer = answered.output.text;
  assert.equal(typeof answer, "string");
  assert.match(answer, /Vue\s*3/i);
  assert.match(answer, /单机/);
  assert.match(
    answer,
    /(?:不.{0,8}(?:使用|引入|需要).{0,8}Redis|Redis.{0,8}(?:不使用|不引入|未使用|未引入))/i,
  );
  assert.equal(answered.output.contextNotice.usedMemory, true);
  assert.ok(
    answered.output.contextNotice.includedMessageIds.includes(
      "live-message-60",
    ),
    "Recent complete code must stay in the prompt after summarizing",
  );
  assert.ok(
    !answered.output.contextNotice.includedMessageIds.includes(
      "live-message-3",
    ),
    "Early correction must be recovered from memory in this bounded long fixture",
  );
  report.answer = answer;
  report.contextNotice = answered.output.contextNotice;
  report.memoryCalls = memoryCalls;
  report.ok = true;
} catch (error: any) {
  report.ok = false;
  report.error = String(error.message).replaceAll(config.apiKey, "[redacted]");
  process.exitCode = 1;
} finally {
  mkdirSync(new URL("../test-results/", import.meta.url), { recursive: true });
  writeFileSync(
    new URL("../test-results/memory-live-report.json", import.meta.url),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
  await app.close();
  await db.close();
}
