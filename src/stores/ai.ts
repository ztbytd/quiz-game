import { defineStore } from "pinia";
import { ref, computed } from "vue";
import {
  api,
  subscribeRun,
  clearIdentity,
  ApiError,
  type Identity,
} from "../infrastructure/ai-client";
import { syncPersonal, clearPersonal } from "../data/content";
import { useLearningStore } from "./learning";
import {
  RunStreamCursor,
  type RunSnapshot,
} from "../infrastructure/run-stream";
import type {
  AiUser,
  AiMessage,
  AiRun,
  Conversation,
  Candidate,
  InterviewOptions,
} from "../../packages/contracts/ai";
import type { ConversationMemory } from "../../packages/contracts/memory";
import {
  mergeConversationPages,
  mergeMessagePages,
  type ConversationPage,
  type HistoryConversation,
  type MessagePage,
} from "../domain/history";
export const useAiStore = defineStore("ai", () => {
  const user = ref<AiUser>(),
    enabled = ref(false),
    checking = ref(true),
    error = ref(""),
    conversations = ref<HistoryConversation[]>([]),
    current = ref<Conversation>(),
    messages = ref<AiMessage[]>([]),
    run = ref<RunSnapshot>(),
    streamRevision = ref(0),
    tasks = ref<AiRun[]>([]),
    candidates = ref<Candidate[]>([]),
    usage = ref({ consumed: 0, reserved: 0, limit: 0 }),
    sending = ref(false),
    busy = ref(false);
  const historySupported = ref(false),
    memorySupported = ref(false),
    backupStatusSupported = ref(false),
    automaticMemorySupported = ref(false),
    automaticMemoryNotice = ref(""),
    memoryRun = ref<RunSnapshot>(),
    memoryConnectionError = ref(false),
    historyLoading = ref(false),
    historyError = ref(""),
    historyChanged = ref(false),
    historyHasMore = ref(false),
    historyQuery = ref(""),
    messageLoading = ref<"older" | "newer" | "">(""),
    messageError = ref(""),
    conversationUnavailable = ref(false),
    hasOlderMessages = ref(false),
    hasNewerMessages = ref(false);
  let historyCursor: string | null = null,
    historyRevision = "",
    historyGeneration = "",
    historyRequest = 0,
    messageRequest = 0,
    historyController: AbortController | undefined,
    historyInitialized = false,
    messageController: AbortController | undefined,
    previousMessageCursor: string | null = null,
    nextMessageCursor: string | null = null;
  type HistoryCache = {
    items: HistoryConversation[];
    cursor: string | null;
    hasMore: boolean;
    revision: string;
    generation: string;
    changed: boolean;
  };
  let defaultHistory: HistoryCache | undefined;
  const active = computed(
    () => !!run.value && ["queued", "running"].includes(run.value.status),
  );
  const resultReadPending = ref(false);
  let readingResult = false;
  async function recoverResult() {
    const latest = run.value;
    if (
      !resultReadPending.value ||
      readingResult ||
      !latest?.conversation_id ||
      latest.conversation_id !== current.value?.id
    )
      return;
    const version = subscriptionVersion;
    readingResult = true;
    try {
      const data = await readConversation(latest.conversation_id);
      if (version !== subscriptionVersion || run.value?.id !== latest.id)
        return;
      mergeLatestWindow(data);
      resultReadPending.value = false;
      error.value = "";
    } catch (cause) {
      if (version === subscriptionVersion) report(cause);
    } finally {
      if (version === subscriptionVersion) readingResult = false;
    }
  }
  const memoryActive = computed(
    () =>
      memoryRun.value?.conversation_id === current.value?.id &&
      !!memoryRun.value &&
      ["queued", "running"].includes(memoryRun.value.status),
  );
  let memoryUnsubscribe: (() => void) | undefined,
    memoryPoll: ReturnType<typeof setInterval> | undefined,
    memoryWatchVersion = 0;
  function closeMemorySubscription(clear = false) {
    memoryWatchVersion++;
    memoryUnsubscribe?.();
    memoryUnsubscribe = undefined;
    if (memoryPoll) clearInterval(memoryPoll);
    memoryPoll = undefined;
    memoryConnectionError.value = false;
    if (clear) {
      memoryRun.value = undefined;
      automaticMemoryNotice.value = "";
    }
  }
  function watchMemoryRun(value: RunSnapshot) {
    if (
      !memorySupported.value ||
      value.kind !== "memory" ||
      value.conversation_id !== current.value?.id
    )
      return;
    if (!new RunStreamCursor(value.id).snapshot(memoryRun.value, value)) return;
    if (
      memoryRun.value?.id === value.id &&
      memoryRun.value.status === value.status &&
      ["queued", "running"].includes(value.status)
    )
      return;
    closeMemorySubscription();
    memoryRun.value = value;
    if (
      !["queued", "running"].includes(value.status) &&
      automaticMemoryNotice.value
    )
      automaticMemoryNotice.value = [
        "failed",
        "outcome_unknown",
        "canceled",
      ].includes(value.status)
        ? value.error || "自动整理未完成，可查看对话记忆。"
        : "";
    if (!["queued", "running"].includes(value.status)) return;
    const version = memoryWatchVersion,
      owner = user.value?.id;
    const cursor = new RunStreamCursor(value.id);
    cursor.snapshot(undefined, value);
    const valid = () =>
      version === memoryWatchVersion &&
      owner === user.value?.id &&
      memoryRun.value?.id === value.id &&
      current.value?.id === value.conversation_id;
    const accept = (snapshot: RunSnapshot) => {
      if (!valid() || !cursor.snapshot(memoryRun.value, snapshot)) return;
      memoryRun.value = snapshot;
      if (
        !["queued", "running"].includes(snapshot.status) &&
        automaticMemoryNotice.value
      )
        automaticMemoryNotice.value = [
          "failed",
          "outcome_unknown",
          "canceled",
        ].includes(snapshot.status)
          ? snapshot.error || "自动整理未完成，可查看对话记忆。"
          : "";
      memoryConnectionError.value = false;
      if (!["queued", "running"].includes(snapshot.status)) {
        closeMemorySubscription();
        void api<typeof usage.value>("/usage")
          .then((budget) => {
            if (owner === user.value?.id) usage.value = budget;
          })
          .catch(() => {});
      }
    };
    const recover = () => {
      if (!valid()) return;
      memoryConnectionError.value = true;
      if (!memoryPoll)
        memoryPoll = setInterval(() => {
          if (!valid()) return;
          void api<RunSnapshot>(`/runs/${value.id}`)
            .then(accept)
            .catch(() => {
              if (valid()) memoryConnectionError.value = true;
            });
        }, 1800);
    };
    memoryUnsubscribe = subscribeRun(value.id, accept, recover, {
      delta: () => {},
      connected: () => {
        if (!valid()) return;
        memoryConnectionError.value = false;
        if (memoryPoll) clearInterval(memoryPoll);
        memoryPoll = undefined;
      },
    });
  }
  let unsubscribe: (() => void) | undefined,
    poll: ReturnType<typeof setInterval> | undefined;
  let subscriptionVersion = 0,
    pollVersion = 0,
    viewVersion = 0;
  function stopPolling() {
    pollVersion++;
    if (poll) clearInterval(poll);
    poll = undefined;
  }
  function closeSubscription() {
    resultReadPending.value = readingResult = false;
    subscriptionVersion++;
    unsubscribe?.();
    unsubscribe = undefined;
    stopPolling();
  }
  function stopSubscription() {
    viewVersion++;
    messageController?.abort();
    closeSubscription();
    closeMemorySubscription(true);
  }
  function report(e: unknown) {
    error.value = e instanceof Error ? e.message : "请求失败，请重试";
  }
  function cancelHistoryRequests() {
    historyRequest++;
    historyController?.abort();
    historyLoading.value = false;
  }
  function saveDefaultHistory() {
    if (historyQuery.value || !historyInitialized) return;
    defaultHistory = {
      items: [...conversations.value],
      cursor: historyCursor,
      hasMore: historyHasMore.value,
      revision: historyRevision,
      generation: historyGeneration,
      changed: historyChanged.value,
    };
  }
  function resetHistory() {
    cancelHistoryRequests();
    defaultHistory = undefined;
    historyInitialized = false;
    conversations.value = [];
    historyQuery.value = "";
    historyCursor = null;
    historyRevision = historyGeneration = "";
    historyHasMore.value = historyChanged.value = false;
    historyError.value = "";
  }
  function markHistoryChanged() {
    if (!historySupported.value) return;
    if (historyInitialized) historyChanged.value = true;
    if (defaultHistory) defaultHistory.changed = true;
  }
  async function loadHistory(append = false) {
    if (!historySupported.value || !user.value) return;
    if (
      append &&
      (historyLoading.value || historyChanged.value || !historyHasMore.value)
    )
      return;
    cancelHistoryRequests();
    const request = historyRequest,
      owner = user.value.id,
      query = historyQuery.value;
    historyController = new AbortController();
    historyLoading.value = true;
    historyError.value = "";
    const params = new URLSearchParams({ limit: "30" });
    if (query) params.set("q", query);
    if (append && historyCursor) params.set("cursor", historyCursor);
    const valid = () =>
      request === historyRequest &&
      owner === user.value?.id &&
      query === historyQuery.value;
    try {
      const page = await api<ConversationPage>("/conversations?" + params, {
        signal: AbortSignal.any([
          historyController.signal,
          AbortSignal.timeout(8000),
        ]),
      });
      if (!valid()) return;
      conversations.value = append
        ? mergeConversationPages(conversations.value, page.items)
        : page.items;
      historyCursor = page.nextCursor;
      historyHasMore.value = page.hasMore;
      historyRevision = page.listRevision;
      historyGeneration = page.generation;
      if (
        query &&
        defaultHistory &&
        (defaultHistory.revision !== page.listRevision ||
          defaultHistory.generation !== page.generation)
      )
        defaultHistory.changed = true;
      historyChanged.value = false;
      historyInitialized = true;
      saveDefaultHistory();
    } catch (cause) {
      if (!valid()) return;
      if (cause instanceof ApiError && cause.code === "LIST_CHANGED") {
        historyChanged.value = true;
        if (defaultHistory && !query) defaultHistory.changed = true;
      } else
        historyError.value =
          cause instanceof Error ? cause.message : "会话读取失败，请重试。";
    } finally {
      if (valid()) historyLoading.value = false;
    }
  }
  async function searchHistory(query: string) {
    if (!historySupported.value) return;
    saveDefaultHistory();
    cancelHistoryRequests();
    historyQuery.value = query.trim();
    historyError.value = "";
    if (!historyQuery.value && defaultHistory) {
      const cached = defaultHistory;
      conversations.value = [...cached.items];
      historyCursor = cached.cursor;
      historyHasMore.value = cached.hasMore;
      historyRevision = cached.revision;
      historyGeneration = cached.generation;
      historyChanged.value = cached.changed;
      return;
    }
    historyCursor = null;
    historyHasMore.value = historyChanged.value = false;
    conversations.value = [];
    await loadHistory();
  }
  async function refreshHistory() {
    if (historySupported.value) await loadHistory();
    else await refresh();
  }
  async function refreshConversationList() {
    if (!historySupported.value) {
      const owner = user.value?.id;
      const list = await api<{ items: Conversation[] }>("/conversations");
      if (owner === user.value?.id) conversations.value = list.items;
      return;
    }
    if (!historyInitialized) return loadHistory();
    // Keep an expanded list and the user's search; refresh explicitly after mutations.
    const query = historyQuery.value,
      owner = user.value?.id,
      request = historyRequest;
    const params = new URLSearchParams({ limit: "30" });
    if (query) params.set("q", query);
    const page = await api<ConversationPage>("/conversations?" + params);
    if (
      owner !== user.value?.id ||
      request !== historyRequest ||
      query !== historyQuery.value
    )
      return;
    if (!query && conversations.value.length <= 30 && !historyLoading.value) {
      conversations.value = page.items;
      historyCursor = page.nextCursor;
      historyHasMore.value = page.hasMore;
      historyRevision = page.listRevision;
      historyGeneration = page.generation;
      historyChanged.value = false;
      saveDefaultHistory();
      return;
    }
    if (
      page.listRevision !== historyRevision ||
      page.generation !== historyGeneration
    )
      markHistoryChanged();
  }
  function applyIdentity(me: Identity) {
    const supported = me.capabilities?.conversationHistory === 1;
    if (user.value?.id !== me.user.id || historySupported.value !== supported)
      newChat();
    if (user.value?.id !== me.user.id || historySupported.value !== supported)
      resetHistory();
    user.value = me.user;
    enabled.value = me.enabled;
    historySupported.value = supported;
    backupStatusSupported.value = me.capabilities?.backupStatus === 1;
    const supportsMemory = me.capabilities?.conversationMemory === 1;
    if (!supportsMemory) closeMemorySubscription(true);
    memorySupported.value = supportsMemory;
    automaticMemorySupported.value = me.capabilities?.automaticMemory === 1;
  }
  function configureLearningSync(me: Identity) {
    const learning = useLearningStore();
    void learning
      .configureSync(me.user.id, me.capabilities?.learningSync === 1)
      .catch((cause) => {
        if (learning.accountId === me.user.id)
          learning.syncError =
            cause instanceof Error
              ? cause.message
              : "同步暂未连接，可在学习记录中重试。";
      });
  }
  let initPromise: Promise<void> | undefined;
  function init() {
    return (initPromise ??= initialize().finally(() => {
      initPromise = undefined;
    }));
  }
  async function initialize() {
    checking.value = true;
    try {
      const me = await api<Identity>("/me");
      if (useLearningStore().accountId !== me.user.id)
        await clearPersonal(useLearningStore().accountId || "guest", false);
      applyIdentity(me);
      await Promise.all([refresh(), syncPersonal(me.user.id)]);
      await useLearningStore().switchAccount(me.user.id);
      configureLearningSync(me);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        if (useLearningStore().accountId)
          await clearPersonal(useLearningStore().accountId);
        await useLearningStore().switchAccount("");
        user.value = undefined;
        resetHistory();
        historySupported.value = false;
        backupStatusSupported.value = false;
        memorySupported.value = false;
        newChat();
      } else report(e);
    } finally {
      checking.value = false;
    }
  }
  async function refresh() {
    const owner = user.value?.id;
    const [, budget] = await Promise.all([
      refreshConversationList(),
      api("/usage"),
    ]);
    if (owner === user.value?.id) usage.value = budget;
  }
  async function login(
    username: string,
    password: string,
    invitation?: string,
  ) {
    error.value = "";
    busy.value = true;
    try {
      const me = await api<Identity>(
        invitation ? "/auth/register" : "/auth/login",
        {
          method: "POST",
          body: { username, password, ...(invitation ? { invitation } : {}) },
        },
      );
      applyIdentity(me);
      await clearPersonal(useLearningStore().accountId || "guest", false);
      await Promise.all([refresh(), syncPersonal(me.user.id)]);
      await useLearningStore().switchAccount(me.user.id);
      configureLearningSync(me);
    } catch (e) {
      report(e);
    } finally {
      busy.value = false;
    }
  }
  async function logout() {
    await api("/auth/logout", { method: "POST" });
    stopSubscription();
    resetMessageWindow();
    const previousUser = user.value?.id;
    await clearPersonal(previousUser);
    await useLearningStore().switchAccount("");
    user.value = undefined;
    current.value = undefined;
    messages.value = [];
    resetHistory();
    historySupported.value = false;
    backupStatusSupported.value = false;
    memorySupported.value = false;
    run.value = undefined;
    candidates.value = [];
    for (const key of Object.keys(localStorage))
      if (
        key.startsWith(`zhixu-ai-draft:${previousUser}:`) ||
        key.startsWith(`zhixu-ai-pending:${previousUser}:`) ||
        key === `zhixu-ai-generate:${previousUser}`
      )
        localStorage.removeItem(key);
    clearIdentity();
  }
  function resetMessageWindow() {
    messageRequest++;
    messageController?.abort();
    previousMessageCursor = nextMessageCursor = null;
    hasOlderMessages.value = hasNewerMessages.value = false;
    messageLoading.value = "";
    messageError.value = "";
  }
  async function readConversation(
    conversationId: string,
    around?: string,
    signal?: AbortSignal,
  ): Promise<MessagePage> {
    const path = `/conversations/${encodeURIComponent(conversationId)}`;
    if (!historySupported.value) {
      const data = await api(path, { signal });
      return {
        ...data,
        previousCursor: null,
        nextCursor: null,
        hasOlder: false,
        hasNewer: false,
      };
    }
    const params = new URLSearchParams({ limit: "40" });
    if (around) params.set("around", around);
    return api<MessagePage>(path + "/messages?" + params, { signal });
  }
  function replaceMessageWindow(data: MessagePage) {
    current.value = data.conversation;
    messages.value = data.messages;
    previousMessageCursor = data.previousCursor;
    nextMessageCursor = data.nextCursor;
    hasOlderMessages.value = data.hasOlder;
    hasNewerMessages.value = data.hasNewer;
  }
  function mergeLatestWindow(data: MessagePage) {
    const wasEmpty = !messages.value.length;
    current.value = data.conversation;
    if (!historySupported.value) messages.value = data.messages;
    else if (!hasNewerMessages.value) {
      messages.value = mergeMessagePages(messages.value, data.messages);
      nextMessageCursor = data.nextCursor;
      hasNewerMessages.value = data.hasNewer;
      if (wasEmpty) {
        previousMessageCursor = data.previousCursor;
        hasOlderMessages.value = data.hasOlder;
      }
    }
    const row = conversations.value.find(
      (item) => item.id === data.conversation.id,
    );
    if (row) Object.assign(row, data.conversation);
  }
  async function open(conversationId: string, around?: string) {
    const view = ++viewVersion;
    resetMessageWindow();
    messageController = new AbortController();
    closeSubscription();
    closeMemorySubscription(true);
    current.value = undefined;
    messages.value = [];
    run.value = undefined;
    conversationUnavailable.value = true;
    error.value = "";
    busy.value = true;
    try {
      const data = await readConversation(
        conversationId,
        around,
        AbortSignal.any([messageController.signal, AbortSignal.timeout(8000)]),
      );
      if (view !== viewVersion) return;
      replaceMessageWindow(data);
      conversationUnavailable.value = false;
      run.value = undefined;
      // Runs arrive newest first; a successful reply supersedes older failures.
      const latest: AiRun | undefined = data.runs.find(
        (item) => item.kind !== "memory",
      );
      const latestMemory = data.runs.find((item) => item.kind === "memory");
      if (latestMemory) watchMemoryRun(latestMemory);
      if (
        latest &&
        ["queued", "running", "outcome_unknown", "failed", "canceled"].includes(
          latest.status,
        )
      )
        watchRun(latest);
    } catch (e) {
      if (view === viewVersion) report(e);
    } finally {
      if (view === viewVersion) busy.value = false;
    }
  }
  async function loadMessages(direction: "older" | "newer") {
    const conversationId = current.value?.id;
    if (!historySupported.value || !conversationId || messageLoading.value)
      return;
    const cursor =
      direction === "older" ? previousMessageCursor : nextMessageCursor;
    if (!cursor) return;
    const view = viewVersion,
      owner = user.value?.id,
      request = ++messageRequest;
    messageController?.abort();
    messageController = new AbortController();
    messageLoading.value = direction;
    messageError.value = "";
    try {
      const params = new URLSearchParams({
        limit: "40",
        [direction === "older" ? "before" : "after"]: cursor,
      });
      const data = await api<MessagePage>(
        `/conversations/${encodeURIComponent(conversationId)}/messages?` +
          params,
        {
          signal: AbortSignal.any([
            messageController.signal,
            AbortSignal.timeout(8000),
          ]),
        },
      );
      if (
        view !== viewVersion ||
        request !== messageRequest ||
        owner !== user.value?.id ||
        current.value?.id !== conversationId
      )
        return;
      messages.value = mergeMessagePages(messages.value, data.messages);
      current.value = data.conversation;
      if (direction === "older") {
        previousMessageCursor = data.previousCursor;
        hasOlderMessages.value = data.hasOlder;
      } else {
        nextMessageCursor = data.nextCursor;
        hasNewerMessages.value = data.hasNewer;
      }
    } catch (cause) {
      if (
        view === viewVersion &&
        request === messageRequest &&
        current.value?.id === conversationId
      )
        messageError.value =
          cause instanceof Error ? cause.message : "消息读取失败，请重试。";
    } finally {
      if (view === viewVersion && request === messageRequest)
        messageLoading.value = "";
    }
  }
  async function latestMessages() {
    const conversationId = current.value?.id;
    if (!historySupported.value || !conversationId) return;
    const view = viewVersion,
      owner = user.value?.id,
      request = ++messageRequest;
    messageController?.abort();
    messageController = new AbortController();
    messageError.value = "";
    messageLoading.value = "newer";
    try {
      const data = await readConversation(
        conversationId,
        undefined,
        AbortSignal.any([messageController.signal, AbortSignal.timeout(8000)]),
      );
      if (
        view !== viewVersion ||
        request !== messageRequest ||
        owner !== user.value?.id ||
        current.value?.id !== conversationId
      )
        return;
      replaceMessageWindow(data);
    } catch (cause) {
      if (view === viewVersion && request === messageRequest)
        messageError.value =
          cause instanceof Error ? cause.message : "消息读取失败，请重试。";
    } finally {
      if (view === viewVersion && request === messageRequest)
        messageLoading.value = "";
    }
  }
  async function completeConversation() {
    const conversationId = current.value?.id;
    if (!conversationId) return undefined;
    return api<{ conversation: Conversation; messages: AiMessage[] }>(
      `/conversations/${encodeURIComponent(conversationId)}`,
    );
  }
  function newChat() {
    viewVersion++;
    resetMessageWindow();
    closeSubscription();
    closeMemorySubscription(true);
    current.value = undefined;
    messages.value = [];
    run.value = undefined;
    conversationUnavailable.value = false;
    busy.value = false;
    error.value = "";
  }
  async function create(
    context: {
      questionId?: string;
      questionVersion?: number;
      answer?: string;
      scope?: string;
      quote?: string;
      mode?: string;
      interview?: InterviewOptions;
    } = {},
  ) {
    const view = viewVersion;
    const data = await api<Conversation>("/conversations", {
      method: "POST",
      body: { ...context },
    });
    if (view === viewVersion) {
      current.value = data;
      if (!historyQuery.value) conversations.value.unshift(data);
      markHistoryChanged();
    }
    return data;
  }
  async function watchUpdate(value: RunSnapshot) {
    run.value = value;
    if (!["queued", "running"].includes(value.status)) {
      closeSubscription();
      const version = subscriptionVersion;
      if (
        value.conversation_id &&
        current.value?.id === value.conversation_id
      ) {
        let data: MessagePage;
        try {
          data = await readConversation(value.conversation_id);
        } catch (cause) {
          if (version !== subscriptionVersion || run.value?.id !== value.id)
            return;
          if (value.kind !== "assess" || value.status !== "succeeded")
            throw cause;
          resultReadPending.value = true;
          return;
        }
        if (
          version !== subscriptionVersion ||
          run.value?.id !== value.id ||
          current.value?.id !== value.conversation_id
        )
          return;
        mergeLatestWindow(data);
        const memory = data.runs.find((item) => item.kind === "memory");
        if (memory) watchMemoryRun(memory);
      }
      if (version !== subscriptionVersion || run.value?.id !== value.id) return;
      await refresh();
      if (["generate", "check"].includes(value.kind)) await loadQuestions();
      if (
        value.kind === "chat" &&
        value.status === "succeeded" &&
        value.conversation_id &&
        automaticMemorySupported.value
      )
        void observeAutomatic(value.conversation_id);
    }
  }
  async function observeAutomatic(conversationId: string) {
    const owner = user.value?.id,
      view = viewVersion;
    for (const delay of [0, 500, 1000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (
        owner !== user.value?.id ||
        view !== viewVersion ||
        current.value?.id !== conversationId
      )
        return;
      try {
        const memory = await api<ConversationMemory>(
          `/conversations/${encodeURIComponent(conversationId)}/memory`,
        );
        if (
          owner !== user.value?.id ||
          view !== viewVersion ||
          current.value?.id !== conversationId
        )
          return;
        automaticMemoryNotice.value = memory.automaticNotice || "";
        if (memory.latestRun) watchMemoryRun(memory.latestRun);
        if (!memory.autoEnabled || memoryActive.value) return;
      } catch {
        return;
      }
    }
  }
  function watchRun(value: RunSnapshot) {
    closeSubscription();
    run.value = value;
    if (!["queued", "running"].includes(value.status)) return;
    const version = subscriptionVersion;
    const cursor = new RunStreamCursor(value.id);
    cursor.snapshot(undefined, value);
    let connection = 0;
    const valid = () =>
      version === subscriptionVersion && run.value?.id === value.id;
    const recover = () => {
      if (!valid()) return;
      if (!poll)
        poll = setInterval(() => {
          const recovery = pollVersion;
          void api<RunSnapshot>(`/runs/${value.id}`)
            .then((snapshot) => {
              if (
                !valid() ||
                recovery !== pollVersion ||
                !cursor.snapshot(run.value, snapshot)
              )
                return;
              const updated = watchUpdate(snapshot);
              streamRevision.value++;
              void updated.catch((error) => {
                if (valid()) report(error);
              });
            })
            .catch((error) => {
              if (valid() && recovery === pollVersion) report(error);
            });
        }, 1800);
    };
    const connect = () => {
      unsubscribe?.();
      const expected = ++connection;
      let initial = true;
      const live = () => valid() && expected === connection;
      unsubscribe = subscribeRun(
        value.id,
        (snapshot) => {
          if (!live() || !cursor.snapshot(run.value, snapshot)) return;
          stopPolling();
          const updated = watchUpdate(snapshot);
          if (initial) {
            initial = false;
            streamRevision.value++;
          }
          void updated.catch((error) => {
            if (live()) report(error);
          });
        },
        () => {
          if (live()) recover();
        },
        {
          connected: () => {
            if (live()) initial = true;
          },
          delta: (delta) => {
            if (!live()) return;
            const result = cursor.delta(run.value, delta);
            if (result.kind === "resync") {
              connect();
              return;
            }
            if (result.kind === "apply") {
              stopPolling();
              run.value = result.run;
            }
          },
        },
      );
    };
    connect();
  }
  async function send(
    text: string,
    context: {
      questionId?: string;
      questionVersion?: number;
      answer?: string;
      scope?: string;
      quote?: string;
      mode?: string;
      interview?: InterviewOptions;
    } = {},
    action = "chat",
    finalAnswer?: string,
    previousAssessmentId?: string,
  ) {
    if (
      !text.trim() ||
      active.value ||
      memoryActive.value ||
      sending.value ||
      busy.value ||
      conversationUnavailable.value
    )
      return;
    const view = viewVersion;
    error.value = "";
    sending.value = true;
    try {
      if (hasNewerMessages.value) {
        await latestMessages();
        if (view !== viewVersion || hasNewerMessages.value) return;
      }
      const c = current.value || (await create(context));
      if (view !== viewVersion) return;
      const answer =
        finalAnswer ?? (action === "assess" ? context.answer : undefined);
      const signature = JSON.stringify({
        text,
        action,
        answer,
        previousAssessmentId,
      });
      const storageKey = `zhixu-ai-pending:${user.value?.id}:${c.id}`;
      let cached: { key: string; signature: string } | undefined;
      try {
        cached = JSON.parse(localStorage.getItem(storageKey) || "null");
      } catch {}
      const pendingKey =
        cached?.signature === signature ? cached.key : crypto.randomUUID();
      localStorage.setItem(
        storageKey,
        JSON.stringify({ key: pendingKey, signature }),
      );
      const value = await api<AiRun>(`/conversations/${c.id}/messages`, {
        method: "POST",
        body: {
          text,
          key: pendingKey,
          action,
          answer,
          previousAssessmentId,
        },
      });
      if (view !== viewVersion) return;
      localStorage.removeItem(storageKey);
      watchRun(value);
      const acceptedVersion = subscriptionVersion;
      try {
        const data = await readConversation(c.id);
        if (view !== viewVersion) return;
        if (
          acceptedVersion === subscriptionVersion &&
          run.value?.id === value.id
        ) {
          mergeLatestWindow(data);
        }
      } catch (error) {
        if (view === viewVersion) report(error);
      }
      await refresh().catch(report);
      return c.id;
    } catch (e) {
      if (view === viewVersion) report(e);
    } finally {
      sending.value = false;
    }
  }
  async function cancel() {
    if (!run.value) return;
    const runId = run.value.id,
      version = subscriptionVersion;
    try {
      const result = await api<AiRun>(`/runs/${runId}/cancel`, {
        method: "POST",
      });
      if (version !== subscriptionVersion || run.value?.id !== runId) return;
      await watchUpdate(result);
    } catch (e) {
      report(e);
    }
  }
  async function generate(input: {
    scope: string;
    count: number;
    kind: string;
    difficulty: string;
  }) {
    const view = viewVersion;
    error.value = "";
    sending.value = true;
    const storageKey = `zhixu-ai-generate:${user.value?.id}`;
    const signature = JSON.stringify(input);
    let pending: { signature: string; key: string } | undefined;
    try {
      pending = JSON.parse(localStorage.getItem(storageKey) || "null");
    } catch {}
    if (pending?.signature !== signature)
      pending = { signature, key: crypto.randomUUID() };
    localStorage.setItem(storageKey, JSON.stringify(pending));
    try {
      const value = await api<AiRun>("/generations", {
        method: "POST",
        body: { ...input, key: pending!.key },
      });
      localStorage.removeItem(storageKey);
      if (view === viewVersion) watchRun(value);
      return value;
    } catch (e) {
      report(e);
    } finally {
      sending.value = false;
    }
  }
  async function loadQuestions() {
    const data = await api("/my/questions");
    candidates.value = data.items;
    const history = await api("/runs");
    tasks.value = history.items.filter((r: AiRun) => r.kind === "generate");
  }
  async function save(candidateId: string) {
    error.value = "";
    try {
      await api(`/candidates/${candidateId}/save`, { method: "POST" });
      await syncPersonal();
      await loadQuestions();
    } catch (e) {
      report(e);
    }
  }
  async function check(candidate: Candidate) {
    const view = viewVersion;
    error.value = "";
    try {
      const value = await api<AiRun>(`/candidates/${candidate.id}/check`, {
        method: "POST",
        body: { version: candidate.version, key: crypto.randomUUID() },
      });
      if (view === viewVersion) watchRun(value);
    } catch (e) {
      report(e);
    }
  }
  async function rename(conversationId: string, title: string) {
    if (!title.trim()) return;
    await api(`/conversations/${conversationId}`, {
      method: "PATCH",
      body: { title },
    });
    if (current.value?.id === conversationId) current.value.title = title;
    const row = conversations.value.find((item) => item.id === conversationId);
    if (row) row.title = title;
    markHistoryChanged();
    await refresh();
  }
  async function remove(conversationId: string) {
    await api(`/conversations/${conversationId}`, { method: "DELETE" });
    if (current.value?.id === conversationId) newChat();
    conversations.value = conversations.value.filter(
      (item) => item.id !== conversationId,
    );
    if (defaultHistory)
      defaultHistory.items = defaultHistory.items.filter(
        (item) => item.id !== conversationId,
      );
    markHistoryChanged();
    await refresh();
  }
  return {
    user,
    enabled,
    checking,
    error,
    conversations,
    current,
    messages,
    run,
    streamRevision,
    tasks,
    candidates,
    usage,
    sending,
    busy,
    active,
    memorySupported,
    backupStatusSupported,
    automaticMemoryNotice,
    memoryRun,
    memoryActive,
    memoryConnectionError,
    watchMemoryRun,
    historySupported,
    historyLoading,
    historyError,
    historyChanged,
    historyHasMore,
    historyQuery,
    hasOlderMessages,
    hasNewerMessages,
    messageLoading,
    messageError,
    conversationUnavailable,
    cancelHistoryRequests,
    searchHistory,
    loadMoreHistory: () => loadHistory(true),
    refreshHistory,
    loadMessages,
    latestMessages,
    completeConversation,
    init,
    refresh,
    login,
    logout,
    open,
    newChat,
    create,
    send,
    cancel,
    generate,
    loadQuestions,
    save,
    check,
    rename,
    remove,
    stopSubscription,
    watchRun,
    resultReadPending,
    recoverResult,
  };
});
