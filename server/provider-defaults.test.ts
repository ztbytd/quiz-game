import { test } from "node:test";
import assert from "node:assert/strict";
import { provider } from "./provider.ts";
import { tokenLimitField } from "./provider-defaults.ts";

test("site and personal defaults choose the same token field for official and proxy providers", async () => {
  for (const [baseUrl, field] of [
    ["https://api.openai.com/v1", "max_completion_tokens"],
    ["https://api.deepseek.com/v1", "max_tokens"],
    ["https://proxy.example/v1", "max_tokens"],
    ["https://api.openai.com.proxy.example/v1", "max_tokens"],
  ]) {
    assert.equal(tokenLimitField(baseUrl!), field);
    let sent: any;
    const complete = provider({
      baseUrl: baseUrl!,
      apiKey: "fixture",
      model: "unknown-model",
      tokenLimitField: tokenLimitField(baseUrl!),
      request: async (_url, options) => {
        sent = JSON.parse(options.body as string);
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    await complete([{ role: "user", content: "synthetic" }], {
      maxTokens: 1200,
      signal: new AbortController().signal,
    });
    assert.equal(sent[field!], 1200);
    assert.equal(
      sent[field === "max_tokens" ? "max_completion_tokens" : "max_tokens"],
      undefined,
    );
  }
});
