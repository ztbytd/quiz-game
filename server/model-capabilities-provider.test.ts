import { test } from "node:test";
import assert from "node:assert/strict";
import { provider, type Complete } from "./provider.ts";
import { createModelCapabilities } from "./model-capabilities.ts";
import type { Database } from "./db.ts";
const fingerprint = "a".repeat(64);
const checks = createModelCapabilities({
  db: {} as Database,
  describe: async () => ({
    fingerprint,
    configured: true,
    model: "fixture",
    baseUrl: "https://fixture.invalid/v1",
  }),
});
const frame = (text: string, finish = false) =>
  "data: " +
  JSON.stringify({
    choices: [
      { delta: { content: text }, finish_reason: finish ? "stop" : null },
    ],
  }) +
  "\n\n";
function complete(chunks: Array<{ text: string; delay: number }>): Complete {
  return provider({
    model: "fixture",
    apiKey: "synthetic-only",
    baseUrl: "https://fixture.invalid/v1",
    request: async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const chunk of chunks) {
              if (chunk.delay)
                await new Promise((r) => setTimeout(r, chunk.delay));
              controller.enqueue(new TextEncoder().encode(chunk.text));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
}
async function execute(kind: string, call: Complete) {
  return checks.execute(
    { input: { capability: kind, fingerprint } },
    { fingerprint },
    call,
    AbortSignal.timeout(3000),
  );
}
test("SSE headers and multiple events arriving together do not verify incremental streaming", async () => {
  const result = await execute(
    "stream",
    complete([
      {
        text: frame("前半句") + frame("后半句", true) + "data: [DONE]\n\n",
        delay: 0,
      },
    ]),
  );
  assert.equal(result.status, "unverified");
  assert.equal(result.streamEvidence?.chunks, 2);
  assert.equal(result.streamEvidence?.arrivalGroups, 1);
});
test("separate timed content arrivals verify streaming without artificial callback delays", async () => {
  const result = await execute(
    "stream",
    complete([
      { text: frame("前半句"), delay: 0 },
      { text: frame("后半句", true) + "data: [DONE]\n\n", delay: 70 },
    ]),
  );
  assert.equal(result.status, "verified");
  assert.equal(result.streamEvidence?.arrivalGroups, 2);
});
test("JSON fallback can verify chat but cannot verify streaming", async () => {
  const call = provider({
    model: "fixture",
    apiKey: "synthetic-only",
    baseUrl: "https://fixture.invalid/v1",
    request: async () =>
      Response.json({
        choices: [{ message: { content: "一次完整回复" } }],
        usage: { total_tokens: 20 },
      }),
  });
  assert.equal((await execute("chat", call)).status, "verified");
  assert.equal((await execute("stream", call)).status, "unverified");
});
test("structured verification uses the actual generated-question schema, without repair calls", async () => {
  let calls = 0;
  const invalid: Complete = async () => {
    calls++;
    return { text: '{"ok":true}', tokens: 10 };
  };
  assert.equal((await execute("structured", invalid)).status, "failed");
  assert.equal(calls, 1);
  const valid: Complete = async () => ({
    text: JSON.stringify({
      kind: "oral",
      prompt: "为什么微任务会先于下一轮宏任务执行？",
      explanation:
        "执行栈清空后，事件循环先执行微任务检查点并清空微任务队列，再进入下一轮任务。需要区分任务选择与浏览器的渲染时机。",
      knowledgePoints: ["事件循环"],
      angle: "机制",
      rubric: {
        required: ["执行栈清空", "微任务检查点"],
        alternatives: [],
        mistakes: [],
      },
    }),
    tokens: 100,
  });
  assert.equal((await execute("structured", valid)).status, "verified");
});
test("changed configuration stops a queued check before any model call", async () => {
  let calls = 0;
  const call: Complete = async () => {
    calls++;
    return { text: "合成回答", tokens: 10 };
  };
  await assert.rejects(
    () =>
      checks.execute(
        { input: { capability: "chat", fingerprint } },
        { fingerprint: "b".repeat(64) },
        call,
        AbortSignal.timeout(1000),
      ),
    /模型配置已变化/,
  );
  assert.equal(calls, 0);
});
