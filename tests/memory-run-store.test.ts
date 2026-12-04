import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { AiRun } from "../packages/contracts/ai";
const fixture = vi.hoisted(() => ({ api: vi.fn(), subscribe: vi.fn(), account: "" }));
vi.mock("../src/infrastructure/ai-client", () => ({
  api: fixture.api, subscribeRun: fixture.subscribe, clearIdentity: vi.fn(),
  ApiError: class extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } },
}));
vi.mock("../src/data/content", () => ({ syncPersonal: vi.fn(), clearPersonal: vi.fn() }));
vi.mock("../src/stores/learning", () => ({ useLearningStore: () => ({
  get accountId() { return fixture.account; },
  switchAccount: async (id: string) => { fixture.account = id; },
}) }));
import { useAiStore } from "../src/stores/ai";
const conversation = { id: "conversation", title: "会话", mode: "chat", context: {}, updated_at: "" };
const makeRun = (id: string, kind: string, status: AiRun["status"]): AiRun => ({
  id, kind, status, conversation_id: conversation.id, output: {}, created_at: "",
});
const subscriptions = new Map<string, { update: (run: AiRun) => void; fail: () => void; close: ReturnType<typeof vi.fn> }>();
let ai: ReturnType<typeof useAiStore>;
function install(runs: AiRun[], memoryCapability = true) {
  fixture.api.mockImplementation(async (url: string) => {
    if (url === "/me") return { user: { id: "owner", username: "owner", role: "learner" }, enabled: true,
      capabilities: { conversationHistory: 1, ...(memoryCapability ? { conversationMemory: 1 } : {}) } };
    if (url === "/usage") return { consumed: 0, reserved: 10, limit: 300000 };
    if (url.startsWith("/conversations?")) return { items: [conversation], nextCursor: null, hasMore: false, listRevision: "1", generation: "fixture" };
    if (url.includes("/messages?")) return { conversation, messages: [{ id: "message", role: "user", text: "原始聊天", createdAt: "", sequence: "1" }],
      runs, previousCursor: null, nextCursor: null, hasOlder: false, hasNewer: false };
    if (url.startsWith("/runs/")) return { ...runs[0], status: "succeeded" };
    throw new Error("Unexpected fixture request: " + url);
  });
}
beforeEach(() => {
  setActivePinia(createPinia());
  fixture.api.mockReset(); fixture.subscribe.mockReset(); fixture.account = "";
  subscriptions.clear();
  fixture.subscribe.mockImplementation((id, update, fail) => {
    const close = vi.fn(); subscriptions.set(id, { update, fail, close }); return close;
  });
  ai = useAiStore();
});
afterEach(() => { ai.stopSubscription(); vi.useRealTimers(); });

describe("memory task isolation from chat", () => {
  it("recovers a memory task separately and blocks all ordinary actions until it ends", async () => {
    const memory = makeRun("memory", "memory", "running");
    install([memory, makeRun("chat", "chat", "succeeded")]);
    await ai.init(); await ai.open(conversation.id);
    expect(ai.memorySupported).toBe(true);
    expect(ai.run).toBeUndefined();
    expect(ai.memoryActive).toBe(true);
    const before = fixture.api.mock.calls.length;
    for (const action of ["chat", "assess", "followup", "recap"])
      await ai.send("保留为草稿", {}, action);
    expect(fixture.api.mock.calls.length).toBe(before);
    subscriptions.get("memory")!.update({ ...memory, status: "succeeded", output: { memory: { version: 2 } } });
    expect(ai.memoryActive).toBe(false);
    expect(ai.messages.map((message) => message.text)).toEqual(["原始聊天"]);
    expect(ai.run).toBeUndefined();
    expect(subscriptions.get("memory")!.close).toHaveBeenCalledTimes(1);
  });
  it("keeps ordinary run, subscription and streaming text independent from memory progress or cancel", async () => {
    const memory = makeRun("memory", "memory", "queued"), chat = makeRun("chat", "chat", "running");
    install([memory, chat]);
    await ai.init(); await ai.open(conversation.id);
    const chatSub = subscriptions.get("chat")!;
    subscriptions.get("memory")!.update({ ...memory, status: "running" });
    expect(ai.run?.id).toBe("chat");
    expect(chatSub.close).not.toHaveBeenCalled();
    ai.watchMemoryRun({ ...memory, status: "canceled" });
    expect(ai.run?.id).toBe("chat");
    expect(ai.active).toBe(true);
    expect(chatSub.close).not.toHaveBeenCalled();
    ai.watchMemoryRun({ ...memory, status: "running" });
    expect(ai.memoryRun?.status).toBe("canceled");
  });
  it("ignores old memory events after new chat and shuts down memory fallback polling", async () => {
    vi.useFakeTimers();
    const memory = makeRun("memory", "memory", "running");
    install([memory]);
    await ai.init(); await ai.open(conversation.id);
    const observer = subscriptions.get("memory")!;
    observer.fail();
    expect(ai.memoryConnectionError).toBe(true);
    ai.newChat();
    observer.update({ ...memory, status: "succeeded" });
    const before = fixture.api.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(fixture.api).toHaveBeenCalledTimes(before);
    expect(ai.memoryRun).toBeUndefined();
    expect(ai.memoryActive).toBe(false);
    expect(ai.memoryConnectionError).toBe(false);
    expect(observer.close).toHaveBeenCalledTimes(1);
  });
  it("uses legacy chat normally when the memory capability is absent", async () => {
    install([makeRun("chat", "chat", "running")], false);
    await ai.init(); await ai.open(conversation.id);
    expect(ai.memorySupported).toBe(false);
    expect(ai.active).toBe(true);
    ai.watchMemoryRun(makeRun("memory", "memory", "running"));
    expect(ai.memoryRun).toBeUndefined();
    expect(subscriptions.has("memory")).toBe(false);
  });
});
