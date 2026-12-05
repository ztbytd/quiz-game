import { test } from "node:test";
import assert from "node:assert/strict";
import { provider, ProviderError } from "./provider.ts";
test("DONE completes without waiting for the transport to close; a final unterminated line is read at EOF", async () => {
  for (const open of [true, false]) {
    const run = provider({
      baseUrl: "https://example.test/v1",
      model: "fixture",
      apiKey: "fixture",
      request: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"choices":[{"delta":{"content":"完整"}}],"usage":{"total_tokens":19}}\n\ndata: [DONE]' +
                    (open ? "\n\n" : ""),
                ),
              );
              if (!open) controller.close();
            },
          }),
        ),
    });
    assert.deepEqual(
      await run([], { signal: AbortSignal.timeout(1000), maxTokens: 100 }),
      { text: "完整", tokens: 19 },
    );
  }
});
test("records only sanitized upstream failure stage, counts and known transport code", async () => {
  const invoke = (request: () => Promise<Response>) =>
    provider({
      baseUrl: "https://example.test/v1",
      model: "x",
      apiKey: "fixture",
      request,
    })([], { maxTokens: 100, signal: AbortSignal.timeout(500) });
  await assert.rejects(
    () =>
      invoke(async () => {
        throw new Error("private", {
          cause: { code: "ECONNRESET", private: "secret" },
        });
      }),
    (e) =>
      e instanceof ProviderError &&
      e.evidence.stage === "connection" &&
      e.evidence.code === "ECONNRESET" &&
      !JSON.stringify(e).includes("secret"),
  );
  await assert.rejects(
    () =>
      invoke(
        async () =>
          new Response(
            'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
          ),
      ),
    (e) =>
      e instanceof ProviderError &&
      e.evidence.stage === "stream" &&
      e.evidence.chunks === 1 &&
      e.evidence.reason === "interrupted",
  );
});
test("structured output is received through SSE across arbitrary chunk boundaries", async (t) => {
  let body: any;
  const stream =
    "data: " +
    JSON.stringify({
      choices: [
        { delta: { content: '{"问题":"取消请求"}' }, finish_reason: null },
      ],
    }) +
    "\n\ndata: " +
    JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) +
    "\n\ndata: " +
    JSON.stringify({ choices: [], usage: { total_tokens: 123 } }) +
    "\n\ndata: [DONE]\n\n";
  const bytes = new TextEncoder().encode(stream);
  t.mock.method(globalThis, "fetch", async (_url: any, options: any) => {
    body = JSON.parse(options.body);
    return new Response(
      new ReadableStream({
        start(c) {
          for (let i = 0; i < bytes.length; i += 7)
            c.enqueue(bytes.slice(i, i + 7));
          c.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const result = await provider({
    baseUrl: "https://example.test/v1",
    apiKey: "test",
    model: "test",
  })([{ role: "user", content: "生成" }], {
    structured: true,
    maxTokens: 100,
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(body.stream, true);
  assert.equal(body.response_format.type, "json_object");
  assert.equal(body.max_completion_tokens, 100);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.thinking, undefined);
  assert.equal(result.text, '{"问题":"取消请求"}');
  assert.equal(result.tokens, 123);
});
test("DeepSeek uses max_tokens, disables thinking, and reads usage from the final content chunk", async (t) => {
  let body: any;
  let requestUrl = "";
  const stream =
    [
      {
        choices: [
          { delta: { reasoning_content: "内部推理" }, finish_reason: null },
        ],
        usage: null,
      },
      {
        choices: [
          {
            delta: { content: '{"answer":"校验请求序号"}' },
            finish_reason: null,
          },
        ],
        usage: null,
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { total_tokens: 87 },
      },
    ]
      .map((chunk) => "data: " + JSON.stringify(chunk) + "\n\n")
      .join("") + "data: [DONE]\n\n";
  t.mock.method(globalThis, "fetch", async (url: any, options: any) => {
    requestUrl = String(url);
    body = JSON.parse(options.body);
    return new Response(stream, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const deltas: string[] = [];
  const result = await provider({
    baseUrl: "https://api.deepseek.com",
    apiKey: "test",
    model: "deepseek-flash",
  })([{ role: "user", content: "请用 JSON 回答怎样避免旧请求覆盖结果。" }], {
    structured: true,
    maxTokens: 400,
    signal: AbortSignal.timeout(3000),
    delta: async (value) => {
      deltas.push(value);
    },
  });
  assert.equal(requestUrl, "https://api.deepseek.com/chat/completions");
  assert.equal(body.max_tokens, 400);
  assert.equal(body.max_completion_tokens, undefined);
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.equal(body.stream_options.include_usage, true);
  assert.equal(body.response_format.type, "json_object");
  assert.deepEqual(deltas, ['{"answer":"校验请求序号"}']);
  assert.deepEqual(result, { text: '{"answer":"校验请求序号"}', tokens: 87 });
});
test("DeepSeek Flash through a compatible proxy keeps its token and thinking parameters", async (t) => {
  let body: any;
  t.mock.method(globalThis, "fetch", async (_url: any, options: any) => {
    body = JSON.parse(options.body);
    return new Response(
      'data: {"choices":[{"delta":{"content":"可用"},"finish_reason":"stop"}],"usage":{"total_tokens":12}}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const result = await provider({
    baseUrl: "https://compatible.example/v1",
    apiKey: "fake-test-key",
    model: "deepseek-v4.1-flash",
  })([{ role: "user", content: "连通性测试" }], {
    structured: true,
    maxTokens: 1200,
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(body.max_tokens, 1200);
  assert.equal(body.max_completion_tokens, undefined);
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.equal(body.stream, true);
  assert.equal(body.response_format.type, "json_object");
  assert.equal(result.text, "可用");
});

test("truncated stream is rejected rather than saved as a completed answer", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response('data: {"choices":[{"delta":{"content":"半个答案"}}]}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  await assert.rejects(
    () =>
      provider({
        baseUrl: "https://example.test/v1",
        apiKey: "test",
        model: "test",
      })([], { maxTokens: 100, signal: AbortSignal.timeout(3000) }),
    /输出未完成/,
  );
});
