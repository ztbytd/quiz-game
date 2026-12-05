import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import type {
  ConversationMemory,
  MemoryEstimate,
} from "../packages/contracts/memory";
const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../src/infrastructure/ai-client", () => ({
  api: fixture.api,
  ApiError: class extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
    ) {
      super(message);
    }
  },
}));
import { ApiError } from "../src/infrastructure/ai-client";
import {
  copySummary,
  useConversationMemory,
} from "../src/composables/useConversationMemory";

const scopes: ReturnType<typeof effectScope>[] = [];
function setup(isCurrent = () => true) {
  const scope = effectScope();
  scopes.push(scope);
  const observeRun = vi.fn();
  return {
    ...scope.run(() =>
      useConversationMemory({
        conversationId: "conversation",
        isCurrent,
        observeRun,
      }),
    )!,
    observeRun,
    scope,
  };
}
const state = (
  patch: Partial<ConversationMemory> = {},
): ConversationMemory => ({
  conversationId: "conversation",
  version: 1,
  enabled: true,
  fixedBackground: "Vue 3 移动端项目",
  summary: null,
  summaryOrigin: null,
  coveredThrough: null,
  updatedAt: null,
  latestRun: null,
  inputByteLimit: 98304,
  ...patch,
});
const plan = (patch: Partial<MemoryEstimate> = {}): MemoryEstimate => ({
  id: "estimate",
  version: 1,
  requestedThrough: "60",
  coveredThrough: "50",
  coveredMessageCount: 50,
  remainingMessageCount: 10,
  callCount: 2,
  maxCalls: 2,
  maxOutputTokens: 1200,
  inputBytes: 60000,
  estimatedTokens: 15000,
  expiresAt: "2099-01-01T00:00:00Z",
  model: "fixture",
  complete: false,
  warnings: ["本次未纳入剩余 10 条消息"],
  ...patch,
});
beforeEach(() => {
  fixture.api.mockReset();
});
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
});

describe("conversation memory editing and explicit model calls", () => {
  it("saves explicit automatic-memory consent without estimating or starting a model", async () => {
    fixture.api
      .mockResolvedValueOnce(state({ autoEnabled: false }))
      .mockResolvedValueOnce(state({ version: 2, autoEnabled: true }));
    const memory = setup();
    await memory.load();
    memory.background.value = "尚未保存的背景草稿";
    await memory.setAutomatic(true);
    expect(fixture.api.mock.calls.at(-1)?.[1]).toMatchObject({
      method: "PUT",
      body: { version: 1, autoEnabled: true },
    });
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(memory.background.value).toBe("尚未保存的背景草稿");
    expect(memory.observeRun).not.toHaveBeenCalled();
  });
  it("reads and saves fixed background with a base version and never builds implicitly", async () => {
    fixture.api
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(
        state({ version: 2, fixedBackground: "禁止新增依赖" }),
      );
    const memory = setup();
    await memory.load();
    memory.background.value = "禁止新增依赖";
    await memory.saveBackground();
    expect(
      fixture.api.mock.calls.map(([url, options]) => [
        url,
        options.method,
        options.body,
      ]),
    ).toEqual([
      ["/conversations/conversation/memory", undefined, undefined],
      [
        "/conversations/conversation/memory",
        "PUT",
        { version: 1, fixedBackground: "禁止新增依赖" },
      ],
    ]);
    expect(memory.backgroundDirty.value).toBe(false);
    expect(memory.memory.value?.version).toBe(2);
    expect(memory.observeRun).not.toHaveBeenCalled();
  });
  it("requires a preview before an explicit build, preserves one idempotency key after an uncertain request", async () => {
    fixture.api
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(plan())
      .mockRejectedValueOnce(new ApiError(0, "网络超时"))
      .mockResolvedValueOnce({
        id: "memory-run",
        kind: "memory",
        status: "queued",
        output: {},
        conversation_id: "conversation",
      });
    const memory = setup();
    await memory.load();
    await memory.build();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    await memory.getEstimate();
    expect(memory.estimate.value?.remainingMessageCount).toBe(10);
    expect(fixture.api.mock.calls.some(([url]) => url.endsWith("/build"))).toBe(
      false,
    );
    await memory.build();
    expect(memory.estimate.value).toBeDefined();
    await memory.build();
    const calls = fixture.api.mock.calls.filter(([url]) =>
      url.endsWith("/build"),
    );
    expect(calls[0][1].body).toEqual(calls[1][1].body);
    expect(calls[0][1].body).toMatchObject({
      estimateId: "estimate",
      version: 1,
    });
    expect(memory.observeRun).toHaveBeenCalledTimes(1);
    expect(memory.estimate.value).toBeUndefined();
  });
  it("keeps both editing drafts on conflict and refresh, then saves against the refreshed version", async () => {
    const summary = copySummary(null);
    summary.constraints.push({
      text: "旧约束",
      sources: [{ messageId: "m1", quote: "旧约束" }],
    });
    fixture.api
      .mockResolvedValueOnce(state({ summary }))
      .mockRejectedValueOnce(
        new ApiError(409, "版本冲突", "MEMORY_VERSION_CONFLICT"),
      )
      .mockResolvedValueOnce(
        state({ version: 3, summary, fixedBackground: "其他页面保存的背景" }),
      )
      .mockResolvedValueOnce(state({ version: 4, summary }));
    const memory = setup();
    await memory.load();
    memory.background.value = "本地背景草稿";
    memory.editSummary();
    memory.summaryDraft.value.constraints[0].text = "本地约束草稿";
    await memory.saveSummary();
    expect(memory.conflict.value).toBe(true);
    expect(memory.editing.value).toBe(true);
    await memory.load();
    expect(memory.conflict.value).toBe(false);
    expect(memory.background.value).toBe("本地背景草稿");
    expect(memory.summaryDraft.value.constraints[0].text).toBe("本地约束草稿");
    await memory.saveSummary();
    expect(fixture.api.mock.calls.at(-1)?.[1].body).toMatchObject({
      version: 3,
      summary: {
        constraints: [
          {
            text: "本地约束草稿",
            sources: [{ messageId: "m1", quote: "旧约束" }],
          },
        ],
      },
    });
    expect(memory.background.value).toBe("本地背景草稿");
  });
  it("invalidates an estimate when saved background changes, without discarding another unsaved field", async () => {
    fixture.api
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(plan())
      .mockResolvedValueOnce(state({ version: 2, enabled: false }));
    const memory = setup();
    await memory.load();
    await memory.getEstimate();
    memory.background.value = "尚未保存";
    await memory.setEnabled(false);
    expect(memory.background.value).toBe("尚未保存");
    expect(memory.estimate.value).toBeUndefined();
    await memory.getEstimate();
    expect(fixture.api).toHaveBeenCalledTimes(3);
  });
  it("drops a late response after owner changes and aborts requests on scope disposal", async () => {
    let current = true;
    let resolve!: (value: ConversationMemory) => void;
    fixture.api.mockImplementation(
      () =>
        new Promise<ConversationMemory>((done) => {
          resolve = done;
        }),
    );
    const memory = setup(() => current);
    const reading = memory.load();
    const signal: AbortSignal = fixture.api.mock.calls[0][1].signal;
    current = false;
    memory.scope.stop();
    resolve(state({ fixedBackground: "前账号私有资料" }));
    await reading;
    expect(signal.aborted).toBe(true);
    expect(memory.memory.value).toBeUndefined();
    expect(memory.background.value).toBe("");
    expect(memory.observeRun).not.toHaveBeenCalled();
  });
  it("rejects expired or provider-invalid plans without automatically calling estimate or build again", async () => {
    fixture.api
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(plan({ expiresAt: "2000-01-01T00:00:00Z" }));
    const memory = setup();
    await memory.load();
    await memory.getEstimate();
    await memory.build();
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(memory.error.value).toContain("过期");
    fixture.api
      .mockResolvedValueOnce(plan())
      .mockRejectedValueOnce(
        new ApiError(409, "模型配置已改变", "PROVIDER_CHANGED"),
      );
    await memory.getEstimate();
    await memory.build();
    expect(memory.estimate.value).toBeUndefined();
    expect(fixture.api).toHaveBeenCalledTimes(4);
  });
  it("cancels a run and deletes only memory with its version; neither operation calls a model", async () => {
    const run = {
      id: "memory-run",
      kind: "memory",
      status: "running" as const,
      output: {},
      created_at: "",
      conversation_id: "conversation",
    };
    fixture.api
      .mockResolvedValueOnce(state({ latestRun: run }))
      .mockResolvedValueOnce({ ...run, status: "canceled" })
      .mockResolvedValueOnce(state({ version: 2, fixedBackground: "" }));
    const memory = setup();
    await memory.load();
    await memory.cancel(run);
    await memory.remove();
    expect(fixture.api.mock.calls.at(-1)?.[1]).toMatchObject({
      method: "DELETE",
      body: { version: 1 },
    });
    expect(fixture.api.mock.calls[1][0]).toBe("/runs/memory-run/cancel");
    expect(memory.background.value).toBe("");
    expect(memory.memory.value?.version).toBe(2);
    expect(fixture.api.mock.calls.some(([url]) => url.endsWith("/build"))).toBe(
      false,
    );
  });
});
