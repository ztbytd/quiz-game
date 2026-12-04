import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
const fixture = vi.hoisted(() => ({ api: vi.fn(), account: "" }));
vi.mock("../src/infrastructure/ai-client", () => ({
  api: fixture.api,
  subscribeRun: vi.fn(() => () => {}),
  clearIdentity: vi.fn(),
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
vi.mock("../src/data/content", () => ({
  syncPersonal: vi.fn(),
  clearPersonal: vi.fn(),
}));
vi.mock("../src/stores/learning", () => ({
  useLearningStore: () => ({
    get accountId() {
      return fixture.account;
    },
    switchAccount: async (id: string) => {
      fixture.account = id;
    },
  }),
}));
import { useAiStore } from "../src/stores/ai";
import { ApiError } from "../src/infrastructure/ai-client";

const conversation = (id: string) => ({
  id,
  title: id,
  mode: "chat",
  context: {},
  updated_at: "2026-12-05T00:00:00Z",
});
const list = (
  ids: string[],
  nextCursor: string | null = null,
  revision = "1",
) => ({
  items: ids.map(conversation),
  nextCursor,
  hasMore: !!nextCursor,
  listRevision: revision,
  generation: "fixture-generation",
});
const messagePage = (
  from: number,
  to: number,
  previousCursor: string | null,
  nextCursor: string | null,
) => ({
  conversation: conversation("conversation"),
  runs: [],
  previousCursor,
  nextCursor,
  hasOlder: !!previousCursor,
  hasNewer: !!nextCursor,
  messages: Array.from({ length: to - from + 1 }, (_, index) => ({
    id: "message-" + (from + index),
    sequence: String(from + index),
    role: "assistant",
    text: "消息" + (from + index),
    createdAt: "2026-12-05T00:00:00Z",
  })),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function install(handler: (path: string) => unknown, owner = () => "owner-a") {
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/me")
      return {
        user: { id: owner(), username: owner(), role: "learner" },
        enabled: true,
        csrf: "fixture",
        capabilities: { conversationHistory: 1 },
      };
    if (path === "/usage") return { consumed: 0, reserved: 0, limit: 300000 };
    return handler(path);
  });
}
beforeEach(() => {
  setActivePinia(createPinia());
  fixture.api.mockReset();
  fixture.account = "";
});
describe("conversation history state", () => {
  it("restores all loaded normal pages after clearing a server-side search", async () => {
    install((path) => {
      const url = new URL(path, "https://fixture.invalid");
      if (url.searchParams.get("q")) return list(["body-match"]);
      return url.searchParams.has("cursor")
        ? list(["page-two"])
        : list(["page-one"], "next");
    });
    const ai = useAiStore();
    await ai.init();
    await ai.loadMoreHistory();
    expect(ai.conversations.map((row) => row.id)).toEqual([
      "page-one",
      "page-two",
    ]);
    await ai.searchHistory("正文");
    expect(ai.conversations[0]?.id).toBe("body-match");
    await ai.searchHistory("");
    expect(ai.conversations.map((row) => row.id)).toEqual([
      "page-one",
      "page-two",
    ]);
    expect(ai.historyHasMore).toBe(false);
  });
  it("keeps an existing page on LIST_CHANGED and requires explicit refresh", async () => {
    let changed = false;
    install((path) => {
      const url = new URL(path, "https://fixture.invalid");
      if (url.searchParams.has("cursor")) {
        changed = true;
        throw new ApiError(409, "列表已更新", "LIST_CHANGED");
      }
      return changed ? list(["fresh"], null, "2") : list(["original"], "next");
    });
    const ai = useAiStore();
    await ai.init();
    await ai.loadMoreHistory();
    expect(ai.historyChanged).toBe(true);
    expect(ai.conversations[0]?.id).toBe("original");
    await ai.refreshHistory();
    expect(ai.historyChanged).toBe(false);
    expect(ai.conversations[0]?.id).toBe("fresh");
  });
  it("ignores a delayed old query after account identity changes", async () => {
    let owner = "owner-a";
    const late = deferred<ReturnType<typeof list>>();
    install(
      (path) =>
        new URL(path, "https://fixture.invalid").searchParams.has("q")
          ? late.promise
          : list([owner]),
      () => owner,
    );
    const ai = useAiStore();
    await ai.init();
    const pending = ai.searchHistory("旧账号资料");
    owner = "owner-b";
    await ai.init();
    late.resolve(list(["owner-a-private"]));
    await pending;
    expect(ai.user?.id).toBe("owner-b");
    expect(ai.conversations.map((row) => row.id)).toEqual(["owner-b"]);
    expect(ai.historyQuery).toBe("");
  });
  it("ignores an earlier message-page response after jumping to the latest window", async () => {
    const late = deferred<ReturnType<typeof messagePage>>();
    install((path) => {
      const url = new URL(path, "https://fixture.invalid");
      if (url.pathname === "/conversations") return list(["conversation"]);
      if (url.searchParams.has("around"))
        return messagePage(50, 90, "before-50", "after-90");
      if (url.searchParams.has("before")) return late.promise;
      return messagePage(111, 150, "before-111", null);
    });
    const ai = useAiStore();
    await ai.init();
    await ai.open("conversation", "message-70");
    const pending = ai.loadMessages("older");
    await ai.latestMessages();
    late.resolve(messagePage(10, 49, "before-10", "after-49"));
    await pending;
    expect(ai.messages.map((row) => row.id)).toEqual(
      Array.from({ length: 40 }, (_, index) => "message-" + (111 + index)),
    );
    expect(ai.hasNewerMessages).toBe(false);
    expect(ai.messageLoading).toBe("");
  });
  it("clears the previous conversation and blocks sending after a missing target", async () => {
    install((path) => {
      const url = new URL(path, "https://fixture.invalid");
      if (url.pathname === "/conversations") return list(["conversation"]);
      if (url.pathname.includes("/deleted/"))
        throw new ApiError(404, "会话不存在");
      return messagePage(111, 150, "before-111", null);
    });
    const ai = useAiStore();
    await ai.init();
    await ai.open("conversation");
    expect(ai.current?.id).toBe("conversation");
    await ai.open("deleted");
    expect(ai.current).toBeUndefined();
    expect(ai.messages).toEqual([]);
    expect(ai.conversationUnavailable).toBe(true);
    const count = fixture.api.mock.calls.length;
    await ai.send("不能发送给之前的会话");
    expect(fixture.api.mock.calls.length).toBe(count);
    ai.newChat();
    expect(ai.conversationUnavailable).toBe(false);
    expect(ai.busy).toBe(false);
    await ai.open("conversation");
    expect(ai.current?.id).toBe("conversation");
    expect(ai.conversationUnavailable).toBe(false);
  });
  it("clears paged windows when the server falls back to the legacy capability", async () => {
    install((path) =>
      new URL(path, "https://fixture.invalid").pathname === "/conversations"
        ? list(["conversation"])
        : messagePage(50, 90, "before-50", "after-90"),
    );
    const ai = useAiStore();
    await ai.init();
    await ai.open("conversation", "message-70");
    expect(ai.hasNewerMessages).toBe(true);
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string) =>
      path === "/me"
        ? {
            user: { id: "owner-a", username: "owner-a", role: "learner" },
            enabled: true,
            csrf: "fixture",
          }
        : previous(path),
    );
    await ai.init();
    expect(ai.historySupported).toBe(false);
    expect(ai.hasNewerMessages).toBe(false);
    expect(ai.messages).toEqual([]);
    expect(ai.current).toBeUndefined();
  });
  it("new chat releases a pending open and ignores its late response", async () => {
    const late = deferred<ReturnType<typeof messagePage>>();
    install((path) =>
      new URL(path, "https://fixture.invalid").pathname === "/conversations"
        ? list(["conversation"])
        : late.promise,
    );
    const ai = useAiStore();
    await ai.init();
    const pending = ai.open("conversation");
    expect(ai.busy).toBe(true);
    expect(ai.conversationUnavailable).toBe(true);
    ai.newChat();
    expect(ai.busy).toBe(false);
    expect(ai.conversationUnavailable).toBe(false);
    late.resolve(messagePage(111, 150, "before-111", null));
    await pending;
    expect(ai.current).toBeUndefined();
    expect(ai.messages).toEqual([]);
    expect(ai.busy).toBe(false);
    expect(ai.conversationUnavailable).toBe(false);
  });
});
