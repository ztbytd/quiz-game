<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onBeforeUnmount,
  ref,
  useId,
  watch,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import { useAiStore } from "../stores/ai";
import { useLearningStore } from "../stores/learning";
import { questionById } from "../data/content";
import AiMarkdown from "../components/AiMarkdown.vue";
import AiInterviewReport from "../components/AiInterviewReport.vue";
import AiAssessmentRevision from "../components/AiAssessmentRevision.vue";
import AiHistoryStatus from "../components/AiHistoryStatus.vue";
import AiMemoryPanel from "../components/AiMemoryPanel.vue";
import AppIcon from "../components/AppIcon.vue";
import AppDialog from "../components/AppDialog.vue";
import { useStreamText } from "../composables/useStreamText";
import { api } from "../infrastructure/ai-client";
import type { StudyQuestion } from "../domain/types";
import type { Assessment } from "../../packages/contracts/ai";
function currentImprovements(review: Assessment) {
  const compared = new Set(review.progress?.map((item) => item.currentPoint));
  return review.improvements.filter(
    (item) => item.type !== "拓展" && !compared.has(item.point),
  );
}
function currentCovered(review: Assessment) {
  return review.covered.filter(
    (item) =>
      !review.progress?.some(
        (comparison) =>
          comparison.resolved &&
          comparison.evidence === item.quote &&
          comparison.reason === item.comment,
      ),
  );
}
const props = defineProps<{
  embedded?: boolean;
  question?: StudyQuestion;
  answerText?: string;
  quote?: string;
  initialAction?: "chat" | "assess";
}>();
const emit = defineEmits<{ close: []; revised: [answer: string] }>();
const ai = useAiStore(),
  learning = useLearningStore(),
  route = useRoute(),
  router = useRouter();
const text = ref(""),
  loginName = ref(""),
  password = ref(""),
  invitation = ref(""),
  registering = ref(false),
  historyOpen = ref(false),
  search = ref(""),
  contextOpen = ref(false),
  memoryOpen = ref(false),
  newContent = ref(false),
  copied = ref(""),
  savedNote = ref("");
const searchPending = ref(false),
  desktopHistory = ref<HTMLElement>(),
  drawerHistory = ref<HTMLElement>(),
  highlightedMessage = ref("");
let searchTimer: ReturnType<typeof setTimeout> | undefined,
  searchVersion = 0,
  messageViewRequest = 0,
  pagingMessages = false,
  openingMessages = false,
  highlightTimer: ReturnType<typeof setTimeout> | undefined;
const defaultScroll = { desktop: 0, drawer: 0 };
const authFormId = useId();
const passwordVisible = ref(false);
const composing = ref(false);
let compositionEndedAt = Number.NEGATIVE_INFINITY;
let composerBlurFrame: number | undefined;
const transcript = ref<HTMLElement>(),
  input = ref<HTMLTextAreaElement>(),
  accountOpen = ref(false),
  historyTarget = ref(false);
const ready = ref(false);
const memoryConversationId = computed(() =>
  !props.embedded && typeof route.params.id === "string"
    ? route.params.id
    : ai.current?.id,
);
const contextNotice = computed(() => {
  const message = ai.run?.output?.contextNotice?.message;
  return typeof message === "string" ? message : "";
});
watch(
  [() => ai.user?.id, () => ai.current?.id],
  () => {
    memoryOpen.value = false;
  },
  { flush: "sync" },
);
async function openMemorySource(messageId: string) {
  const conversationId = ai.current?.id;
  if (!conversationId) return;
  memoryOpen.value = false;
  if (
    props.embedded ||
    (route.params.id === conversationId && route.query.message === messageId)
  )
    await openMessageView(conversationId, messageId);
  else await openConversation(conversationId, messageId);
}
function openMemory(event: MouseEvent) {
  if (event.currentTarget instanceof HTMLButtonElement)
    event.currentTarget.focus({ preventScroll: true });
  memoryOpen.value = true;
}
const questionId = ref(
  props.question?.id || String(route.query.question || ""),
);
const nextAction = ref<"chat" | "assess">(
  props.initialAction ?? (route.query.action === "assess" ? "assess" : "chat"),
);
const interviewOptions = ref({ mainQuestions: 6, followups: 2, minutes: 20 });
const notesOpen = ref(false),
  notes = ref<
    Array<{ id: string; title: string; content: string; version: number }>
  >([]);
const noteDraft = ref<{
  id: string;
  title: string;
  content: string;
  version: number;
}>();
const passwordOpen = ref(false),
  currentPassword = ref(""),
  newPassword = ref(""),
  accountNotice = ref("");
async function changePassword() {
  try {
    await api("/auth/password", {
      method: "POST",
      body: {
        currentPassword: currentPassword.value,
        newPassword: newPassword.value,
      },
    });
    currentPassword.value = "";
    newPassword.value = "";
    passwordOpen.value = false;
    accountNotice.value = "密码已更新，其他设备需要重新登录。";
  } catch (e) {
    ai.error = (e as Error).message;
  }
}
async function saveNote() {
  if (!noteDraft.value) return;
  try {
    await api("/notes/" + noteDraft.value.id, {
      method: "PUT",
      body: noteDraft.value,
    });
    noteDraft.value = undefined;
    await showNotes();
  } catch (e) {
    ai.error = (e as Error).message;
  }
}
async function deleteNote(id: string) {
  if (!confirm("删除这条笔记？")) return;
  try {
    await api("/notes/" + id, { method: "DELETE" });
    notes.value = notes.value.filter((n) => n.id !== id);
  } catch (e) {
    ai.error = (e as Error).message;
  }
}
async function exportChat() {
  const owner = ai.user?.id,
    conversationId = ai.current?.id;
  let data;
  try {
    data = await ai.completeConversation();
  } catch (cause) {
    ai.error = cause instanceof Error ? cause.message : "导出失败，请重试。";
    return;
  }
  if (
    !data ||
    disposed ||
    owner !== ai.user?.id ||
    conversationId !== ai.current?.id
  )
    return;
  const content =
    "# " +
    (data.conversation.title || "AI 对话") +
    "\n\n" +
    data.messages
      .map((m) => "## " + (m.role === "user" ? "我" : "AI") + "\n\n" + m.text)
      .join("\n\n");
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/markdown;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "知序对话.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function showNotes() {
  try {
    notes.value = (await api("/notes")).items;
    notesOpen.value = true;
  } catch (error) {
    ai.error = (error as Error).message;
  }
}
async function openAccountNotes() {
  accountOpen.value = false;
  await nextTick();
  document.querySelector<HTMLButtonElement>(".ai-account-trigger")?.focus();
  await showNotes();
}
async function openPassword() {
  accountOpen.value = false;
  await nextTick();
  document.querySelector<HTMLButtonElement>(".ai-account-trigger")?.focus();
  passwordOpen.value = true;
}
function closeAccountOutside(event: PointerEvent) {
  if (
    event.target instanceof Element &&
    !event.target.closest(".ai-sidebar-account")
  )
    accountOpen.value = false;
}
function accountKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || !accountOpen.value) return;
  event.preventDefault();
  event.stopPropagation();
  accountOpen.value = false;
  void nextTick(() => {
    document.querySelector<HTMLButtonElement>(".ai-account-trigger")?.focus();
  });
}
function toggleAccount(event: MouseEvent) {
  // Safari does not consistently focus a button when it is clicked.
  if (event.currentTarget instanceof HTMLButtonElement)
    event.currentTarget.focus({ preventScroll: true });
  accountOpen.value = !accountOpen.value;
}
function openHistory(event: MouseEvent) {
  if (event.currentTarget instanceof HTMLButtonElement)
    event.currentTarget.focus({ preventScroll: true });
  historyOpen.value = true;
}
const contextQuestion = computed(
  () =>
    props.question ||
    ai.current?.context?.question ||
    learning.progress.session?.questionSnapshots?.[questionId.value] ||
    questionById.get(questionId.value),
);
const linkedAnswer = computed(
  () =>
    props.answerText ??
    (ai.current?.context?.answer ||
      (questionId.value ? learning.getRecord(questionId.value).draft : "")),
);
const filtered = computed(() =>
  ai.historySupported
    ? searchPending.value
      ? []
      : ai.conversations
    : ai.conversations.filter((c) =>
        c.title.toLowerCase().includes(search.value.toLowerCase()),
      ),
);
function rememberHistoryScroll() {
  if (desktopHistory.value)
    defaultScroll.desktop = desktopHistory.value.scrollTop;
  if (drawerHistory.value) defaultScroll.drawer = drawerHistory.value.scrollTop;
}
function historyScrolled(event: Event) {
  const list = event.currentTarget as HTMLElement;
  if (!search.value.trim()) {
    if (list === desktopHistory.value) defaultScroll.desktop = list.scrollTop;
    else defaultScroll.drawer = list.scrollTop;
  }
  if (
    ai.historySupported &&
    !searchPending.value &&
    list.scrollHeight - list.scrollTop - list.clientHeight < 80
  )
    void ai.loadMoreHistory();
}
function queueSearch(value: string, previous = "") {
  if (!ai.historySupported) return;
  if (!previous.trim()) rememberHistoryScroll();
  if (searchTimer) clearTimeout(searchTimer);
  ai.cancelHistoryRequests();
  const version = ++searchVersion;
  searchPending.value = true;
  const execute = async () => {
    searchTimer = undefined;
    await ai.searchHistory(value);
    if (disposed || version !== searchVersion) return;
    searchPending.value = false;
    await nextTick();
    if (desktopHistory.value)
      desktopHistory.value.scrollTop = value.trim() ? 0 : defaultScroll.desktop;
    if (drawerHistory.value)
      drawerHistory.value.scrollTop = value.trim() ? 0 : defaultScroll.drawer;
  };
  if (value.trim()) searchTimer = setTimeout(() => void execute(), 300);
  else void execute();
}
watch(search, queueSearch);
watch(
  () => ai.user?.id,
  () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchVersion++;
    searchPending.value = false;
    search.value = "";
    defaultScroll.desktop = defaultScroll.drawer = 0;
  },
);
watch(
  () => ai.historySupported,
  (supported) => {
    if (supported && search.value.trim()) queueSearch(search.value);
  },
);
async function retryHistory() {
  if (ai.historyHasMore && ai.conversations.length) await ai.loadMoreHistory();
  else await ai.refreshHistory();
}
const isInterview = computed(
  () =>
    ai.current?.mode === "interview" ||
    (!ai.current && route.query.mode === "interview"),
);
const interviewFinished = computed(
  () => isInterview.value && ai.current?.context.finished,
);
const streaming = computed(() =>
  !ai.hasNewerMessages &&
  ai.run?.kind !== "generate" &&
  !ai.messages.some((m) => m.runId === ai.run?.id && m.role === "assistant")
    ? ai.run?.output?.text || ""
    : "",
);
const animateStream = computed(
  () =>
    ai.active &&
    !isInterview.value &&
    ["chat", "followup", "recap"].includes(ai.run?.kind || ""),
);
const displayedStreaming = useStreamText(
  streaming,
  animateStream,
  computed(() => `${ai.run?.id || ""}:${ai.streamRevision}`),
);
let disposed = false;
let transcriptFrame: number | undefined;
const examples = [
  {
    icon: "bulb",
    title: "知识答疑",
    text: "用一个请求例子讲清协商缓存，再考我两题。",
  },
  {
    icon: "code",
    title: "项目复盘",
    text: "帮我梳理大文件上传的实现，追问断点续传和并发合并。",
  },
  { icon: "experiment", title: "生成练习", text: "" },
];
const draftKey = computed(() => {
  const prefix = `zhixu-ai-draft:${ai.user?.id || "guest"}:`;
  if (ai.current?.id) return prefix + ai.current.id;
  if (questionId.value) {
    let quoteHash = 0;
    for (const character of props.quote || "")
      quoteHash = (Math.imul(quoteHash, 31) + character.charCodeAt(0)) | 0;
    return (
      prefix +
      `question:${questionId.value}:v${contextQuestion.value?.version || 1}:${props.embedded ? "panel" : "tab"}:${nextAction.value}:${quoteHash >>> 0}`
    );
  }
  return prefix + (isInterview.value ? "interview:new" : "new");
});
const assessmentRequest =
  "请点评我对当前题目的回答，指出已答到的要点和具体遗漏。";
function initialDraft() {
  if (props.quote) return "请结合当前题目，解释我引用的这段内容。";
  if (nextAction.value === "assess") return assessmentRequest;
  if (isInterview.value && !ai.current)
    return "请开始前端工程师岗位的模拟面试，先问一道主问题，再根据我的回答追问。";
  return "";
}
type AssessmentMatch = {
  conversationId: string;
  messageId?: string;
  runId: string;
  status: string;
  error?: string;
};
const lookupError = ref("");
const lookingUp = ref(false);
const recoveredMatch = ref<AssessmentMatch>();
watch(
  () => ai.user?.id,
  () => {
    recoveredMatch.value = undefined;
    lookupError.value = "";
  },
);
async function recoverPracticeAssessment() {
  if (
    !props.embedded ||
    props.initialAction !== "assess" ||
    !props.question ||
    !props.answerText ||
    !ai.user ||
    lookingUp.value
  )
    return;
  const owner = ai.user.id;
  lookupError.value = "";
  lookingUp.value = true;
  try {
    const { match } = await api<{ match: AssessmentMatch | null }>(
      "/assessments/lookup",
      {
        method: "POST",
        body: {
          questionId: props.question.id,
          version: props.question.version || 1,
          answer: props.answerText,
        },
      },
    );
    if (disposed || ai.user?.id !== owner || !match) return;
    await openMessageView(match.conversationId, match.messageId || undefined);
    if (disposed || ai.user?.id !== owner) return;
    if (ai.current?.id !== match.conversationId)
      throw new Error("暂时无法读取原会话");
    recoveredMatch.value = match;
    nextAction.value = "chat";
    if (text.value === assessmentRequest) text.value = "";
  } catch (error) {
    if (!disposed && owner === ai.user?.id)
      lookupError.value = (error as Error).message;
  } finally {
    lookingUp.value = false;
  }
}
function reconnect() {
  if (lookupError.value) void recoverPracticeAssessment();
  if (ai.resultReadPending) void ai.recoverResult();
}
function restoreDraft() {
  text.value = localStorage.getItem(draftKey.value) ?? initialDraft();
}
watch(
  () => [route.query.question, route.query.mode, route.query.action],
  () => {
    if (props.embedded || !ready.value) return;
    if (!route.params.id) {
      ai.newChat();
      questionId.value = String(route.query.question || "");
      nextAction.value = route.query.action === "assess" ? "assess" : "chat";
    }
  },
);
watch(
  draftKey,
  (key) => {
    text.value = localStorage.getItem(key) ?? initialDraft();
  },
  { immediate: true },
);
watch(
  text,
  (value) => {
    localStorage.setItem(draftKey.value, value);
  },
  { flush: "sync" },
);
function resizeInput() {
  const element = input.value;
  if (!element) return;
  element.style.height = "auto";
  if (element.value)
    element.style.height = Math.min(element.scrollHeight, 180) + "px";
}
watch([text, input], resizeInput, { flush: "post" });
async function openConversation(id: string, messageId?: string | null) {
  historyOpen.value = false;
  await router.push({
    path: "/ai/" + id,
    query: messageId ? { message: messageId } : {},
  });
}
async function openMessageView(id: string, messageId?: string) {
  const request = ++messageViewRequest;
  openingMessages = true;
  highlightedMessage.value = "";
  newContent.value = !!messageId;
  if (transcriptFrame !== undefined) cancelAnimationFrame(transcriptFrame);
  transcriptFrame = undefined;
  try {
    await ai.open(id, messageId);
    if (disposed || request !== messageViewRequest || ai.current?.id !== id)
      return;
    if (!ready.value) ready.value = true;
    await nextTick();
    // Loading a conversation remounts the composer; measure after its draft is rendered.
    resizeInput();
    if (messageId && ai.historySupported) {
      const element = transcript.value?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(messageId)}"]`,
      );
      if (element && transcript.value) {
        transcript.value.scrollTop +=
          element.getBoundingClientRect().top -
          transcript.value.getBoundingClientRect().top -
          20;
        highlightedMessage.value = messageId;
        if (highlightTimer) clearTimeout(highlightTimer);
        highlightTimer = setTimeout(() => {
          highlightedMessage.value = "";
        }, 3000);
      }
    } else await scrollEnd();
  } finally {
    if (request === messageViewRequest) openingMessages = false;
  }
}
async function pageMessages(direction: "older" | "newer") {
  const element = transcript.value;
  if (!element || pagingMessages || ai.messageLoading) return;
  const view = ai.current?.id;
  const anchor = [
    ...element.querySelectorAll<HTMLElement>(".ai-message[data-message-id]"),
  ].find(
    (item) =>
      item.getBoundingClientRect().bottom >=
      element.getBoundingClientRect().top,
  );
  const anchorId = anchor?.dataset.messageId,
    top = anchor?.getBoundingClientRect().top;
  const scrollTop = element.scrollTop,
    height = element.scrollHeight;
  pagingMessages = true;
  newContent.value = true;
  try {
    await ai.loadMessages(direction);
    await nextTick();
    if (disposed || view !== ai.current?.id || element !== transcript.value)
      return;
    const retained = anchorId
      ? element.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(anchorId)}"]`,
        )
      : undefined;
    element.scrollTop =
      retained && top !== undefined
        ? element.scrollTop + retained.getBoundingClientRect().top - top
        : scrollTop +
          (direction === "older" ? element.scrollHeight - height : 0);
  } finally {
    pagingMessages = false;
  }
}
async function returnLatest() {
  if (ai.hasNewerMessages) {
    await ai.latestMessages();
    if (ai.hasNewerMessages || ai.messageError) return;
  }
  highlightedMessage.value = "";
  if (!props.embedded && route.query.message)
    await router.replace({ query: { ...route.query, message: undefined } });
  await scrollEnd();
}
async function fresh() {
  historyOpen.value = false;
  accountOpen.value = false;
  ai.newChat();
  if (props.embedded) {
    input.value?.focus();
    return;
  }
  questionId.value = "";
  await router.push("/ai");
  await nextTick();
  input.value?.focus();
}
async function send(
  action: "chat" | "assess" | "followup" | "recap" = nextAction.value,
  override?: string,
) {
  if (composing.value || ai.memoryActive) return;
  const value = override || text.value;
  if (!value.trim()) return;
  const key = draftKey.value;
  const startedRoute = route.fullPath;
  const id = await ai.send(
    value,
    {
      questionId: questionId.value || undefined,
      questionVersion: contextQuestion.value?.version || 1,
      answer: linkedAnswer.value || undefined,
      quote: props.quote,
      mode: isInterview.value ? "interview" : "chat",
      interview: isInterview.value ? interviewOptions.value : undefined,
    },
    action,
    action === "recap" && isInterview.value
      ? text.value.trim() || undefined
      : undefined,
  );
  if (disposed || (!props.embedded && route.fullPath !== startedRoute)) return;
  if (id) {
    nextAction.value = "chat";
    localStorage.removeItem(key);
    text.value = "";
    if (!props.embedded && route.params.id !== id)
      await router.replace("/ai/" + id);
    await scrollEnd();
  } else {
    text.value = value;
    if (!props.embedded && ai.current?.id && route.params.id !== ai.current.id)
      await router.replace("/ai/" + ai.current.id);
  }
}
function compositionStart() {
  composing.value = true;
}
function compositionEnd() {
  composing.value = false;
  compositionEndedAt = performance.now();
}
function compositionChange() {
  if (composing.value) compositionEnd();
}
function keydown(e: KeyboardEvent) {
  if (e.key !== "Enter" || e.shiftKey) return;
  if (
    composing.value ||
    e.isComposing ||
    e.keyCode === 229 ||
    performance.now() - compositionEndedAt < 100
  )
    return;
  // A phone's Return key belongs to its keyboard, including IME candidate selection.
  if (matchMedia("(pointer: coarse)").matches && !e.ctrlKey && !e.metaKey)
    return;
  e.preventDefault();
  void send();
}
async function scrollEnd() {
  newContent.value = false;
  await nextTick();
  if (disposed || transcriptFrame !== undefined) return;
  transcriptFrame = requestAnimationFrame(() => {
    transcriptFrame = undefined;
    if (transcript.value && !newContent.value)
      transcript.value.scrollTop = transcript.value.scrollHeight;
  });
}
function revisionSubmitted(answer: string) {
  if (props.embedded && props.question?.id === ai.current?.context.question?.id)
    emit("revised", answer);
  void scrollEnd();
}
function onScroll() {
  const el = transcript.value;
  if (el)
    newContent.value =
      ai.hasNewerMessages ||
      el.scrollHeight - el.scrollTop - el.clientHeight > 140;
  if (
    el &&
    el.scrollTop < 50 &&
    ai.hasOlderMessages &&
    !openingMessages &&
    !pagingMessages
  )
    void pageMessages("older");
}
watch(
  () => ai.messages.length,
  () => {
    if (
      !newContent.value &&
      !openingMessages &&
      !pagingMessages &&
      !ai.hasNewerMessages
    )
      void scrollEnd();
  },
);
watch(displayedStreaming, () => {
  if (
    !newContent.value &&
    !openingMessages &&
    !pagingMessages &&
    !ai.hasNewerMessages
  )
    void scrollEnd();
});
watch(
  () => [route.params.id, route.query.message] as const,
  async ([value, target], previous) => {
    if (props.embedded || !ready.value) return;
    if (
      value &&
      ai.user &&
      (value !== ai.current?.id || (target && target !== previous?.[1]))
    )
      await openMessageView(
        String(value),
        typeof target === "string" ? target : undefined,
      );
    if (!value && ai.current) ai.newChat();
  },
);
function readAuthForm(form: HTMLFormElement) {
  // Read the native values too: password managers need not dispatch input events.
  const values = new FormData(form);
  loginName.value = String(values.get("username") ?? "").trim();
  password.value = String(values.get("password") ?? "");
  if (registering.value)
    invitation.value = String(values.get("invitation") ?? "").trim();
}
function togglePassword(event: Event) {
  const form = (event.currentTarget as HTMLButtonElement).form;
  if (form) readAuthForm(form);
  passwordVisible.value = !passwordVisible.value;
}
function toggleRegistration(event: Event) {
  const form = (event.currentTarget as HTMLButtonElement).form;
  if (form) readAuthForm(form);
  registering.value = !registering.value;
  passwordVisible.value = false;
  ai.error = "";
}
async function login(event: Event) {
  if (ai.busy) return;
  const form = event.currentTarget as HTMLFormElement;
  readAuthForm(form);
  // Finish the password field's native input session before replacing the form.
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && form.contains(focused)) focused.blur();
  await ai.login(
    loginName.value,
    password.value,
    registering.value ? invitation.value : undefined,
  );
  if (ai.user) {
    password.value = "";
    invitation.value = "";
    await recoverPracticeAssessment();
    passwordVisible.value = false;
    if (route.params.id && String(route.params.id) !== ai.current?.id)
      await openMessageView(
        String(route.params.id),
        typeof route.query.message === "string"
          ? route.query.message
          : undefined,
      );
  }
}
async function logout() {
  try {
    await ai.logout();
    accountOpen.value = false;
    historyOpen.value = false;
    await router.replace("/ai");
  } catch (e) {
    ai.error = (e as Error).message;
  }
}
async function copy(id: string, value: string) {
  try {
    await navigator.clipboard.writeText(value);
    copied.value = id;
    setTimeout(() => (copied.value = ""), 1800);
  } catch {
    ai.error = "浏览器未允许复制，请选中文本后手动复制。";
  }
}
async function note(id: string, value: string) {
  const q = contextQuestion.value;
  if (!q) {
    try {
      await api("/notes", { method: "POST", body: { messageId: id } });
      savedNote.value = id;
    } catch (e) {
      ai.error = (e as Error).message;
    }
    return;
  }
  const before = learning.getRecord(q.id).note;
  learning.setNote(q.id, before ? before + "\n\n" + value : value);
  savedNote.value = id;
}
async function rename(id: string, title: string) {
  const next = window.prompt("会话名称", title);
  if (next)
    try {
      await ai.rename(id, next);
    } catch (error) {
      ai.error = (error as Error).message;
    }
}
async function remove(id: string) {
  if (window.confirm("删除这段对话？已保存的笔记和练习会保留。")) {
    try {
      await ai.remove(id);
      if (!ai.current) await router.replace("/ai");
    } catch (error) {
      ai.error = (error as Error).message;
    }
  }
}
function focusInput(event: FocusEvent) {
  if (event.target !== input.value) return;
  if (composerBlurFrame !== undefined) cancelAnimationFrame(composerBlurFrame);
  composerBlurFrame = undefined;
  document.body.classList.add("ai-keyboard");
}
function blurInput() {
  if (composerBlurFrame !== undefined) cancelAnimationFrame(composerBlurFrame);
  composerBlurFrame = undefined;
  composing.value = false;
  document.body.classList.remove("ai-keyboard");
}
function composerBlur(event: FocusEvent) {
  const composer = event.currentTarget as HTMLElement;
  if (
    event.relatedTarget instanceof Node &&
    composer.contains(event.relatedTarget)
  )
    return;
  if (composerBlurFrame !== undefined) cancelAnimationFrame(composerBlurFrame);
  composerBlurFrame = requestAnimationFrame(() => {
    composerBlurFrame = undefined;
    // Safari can temporarily report no related target while the input keeps focus.
    if (!composer.contains(document.activeElement)) blurInput();
  });
}
onMounted(async () => {
  window.addEventListener("online", reconnect);
  document.addEventListener("pointerdown", closeAccountOutside);
  historyTarget.value =
    !props.embedded && !!document.getElementById("ai-history-slot");
  await ai.init();
  if (disposed) return;
  if (ai.historySupported) search.value = ai.historyQuery;
  if (ai.user && route.params.id)
    await openMessageView(
      String(route.params.id),
      typeof route.query.message === "string" ? route.query.message : undefined,
    );
  if (disposed) return;
  if (!route.params.id) ai.newChat();
  await recoverPracticeAssessment();
  if (disposed) return;
  if (props.embedded && ai.user && !props.quote && !props.initialAction) {
    const previous = ai.conversations.find(
      (c) =>
        c.context.question?.id === props.question?.id &&
        (c.context.question?.version || 1) === (props.question?.version || 1),
    );
    if (previous) await ai.open(previous.id);
  }
  await nextTick();
  restoreDraft();
  ready.value = true;
});
onBeforeUnmount(() => {
  window.removeEventListener("online", reconnect);
  document.removeEventListener("pointerdown", closeAccountOutside);
  disposed = true;
  messageViewRequest++;
  searchVersion++;
  if (searchTimer) clearTimeout(searchTimer);
  if (highlightTimer) clearTimeout(highlightTimer);
  ai.cancelHistoryRequests();
  if (transcriptFrame !== undefined) cancelAnimationFrame(transcriptFrame);
  ai.stopSubscription();
  blurInput();
});
</script>
<template>
  <div
    class="ai-page"
    :class="{
      'is-empty': ai.user && !ai.messages.length && !ai.active,
      'ai-embedded': embedded,
    }"
  >
    <header class="ai-header">
      <button
        v-if="!embedded"
        class="icon-button ai-mobile-history"
        aria-label="打开会话列表"
        @click="openHistory"
      >
        <AppIcon name="menu" /></button
      ><strong>{{
        ai.current?.title || (isInterview ? "AI 模拟面试" : "AI")
      }}</strong>
      <div class="ai-header-actions">
        <button
          v-if="ai.memorySupported && ai.current && ai.user"
          class="ai-memory-trigger"
          aria-label="对话记忆"
          @click="openMemory"
        >
          <AppIcon name="document" :size="17" /><span>记忆</span>
        </button>
        <RouterLink
          v-if="embedded && ai.current"
          :to="'/ai/' + ai.current.id"
          class="ai-text-button"
          >在 AI 中继续</RouterLink
        >
        <button
          v-if="contextQuestion && !embedded"
          class="button button-small"
          @click="contextOpen = !contextOpen"
        >
          <AppIcon name="document" :size="16" />关联题目</button
        ><button
          v-if="embedded || ai.user"
          :class="embedded ? 'icon-button' : 'ai-header-new-chat'"
          aria-label="新对话"
          @click="fresh"
        >
          <AppIcon name="edit" :size="18" /><span v-if="!embedded">新对话</span>
        </button>
        <button
          v-if="embedded"
          class="icon-button"
          aria-label="关闭 AI"
          @click="emit('close')"
        >
          <AppIcon name="close" />
        </button>
      </div>
    </header>
    <div v-if="isInterview && ai.user" class="ai-account">
      <span>{{
        interviewFinished
          ? "本次模拟已结束"
          : `第 ${ai.current?.context.interviewState?.main || 0}/${ai.current?.context.interview?.mainQuestions || interviewOptions.mainQuestions} 组 · 根据回答追问，结束后集中复盘。`
      }}</span><button
        v-if="ai.messages.length && !interviewFinished"
        :disabled="ai.active || ai.memoryActive"
        @click="
          send(
            'recap',
            '结束本次模拟面试，依据我的实际作答给出复盘和参考表达。',
          )
        "
      >
        结束并复盘
      </button>
    </div>
    <AppDialog v-model:open="passwordOpen" label="修改密码">
      <form
        v-if="ai.user"
        class="ai-password-dialog panel"
        @submit.prevent="changePassword"
      >
        <header>
          <h2>修改密码</h2>
          <button
            type="button"
            class="icon-button"
            aria-label="关闭修改密码"
            @click="passwordOpen = false"
          >
            <AppIcon name="close" />
          </button>
        </header>
        <label
          >当前密码<input
            v-model="currentPassword"
            type="password"
            required
            autocomplete="current-password"
        /></label>
        <label
          >新密码<input
            v-model="newPassword"
            type="password"
            required
            minlength="12"
            maxlength="200"
            autocomplete="new-password"
            placeholder="至少 12 位"
        /></label>
        <button class="button button-primary">保存密码</button>
      </form>
    </AppDialog>
    <p v-if="accountNotice" class="ai-account" role="status">
      {{ accountNotice }}
    </p>
    <Teleport v-if="historyTarget" to="#ai-history-slot"
      ><div class="ai-side-history">
        <template v-if="ai.user">
          <button class="ai-new-chat" @click="fresh">
            <AppIcon name="edit" :size="18" />新对话</button
          ><label class="ai-history-search"
            ><AppIcon name="search" :size="16" /><input
              v-model="search"
              placeholder="搜索对话"
              maxlength="100"
              aria-label="搜索对话"
          /></label>
          <p v-if="ai.conversations.length" class="ai-history-label">
            近期对话
          </p>
          <div
            ref="desktopHistory"
            class="ai-history-items"
            @scroll.passive="historyScrolled"
          >
            <div
              v-for="c in filtered"
              :key="c.id"
              class="ai-history-row"
              :class="{
                selected: ai.current?.id === c.id,
                'is-search-result': ai.historySupported && !!search.trim(),
              }"
            >
              <button
                :aria-label="c.title"
                @click="
                  openConversation(
                    c.id,
                    c.matchType === 'message' ? c.messageId : undefined,
                  )
                "
              >
                <span class="ai-history-title">{{ c.title }}</span>
                <template
                  v-if="ai.historySupported && search.trim() && c.matchType"
                >
                  <span class="ai-history-match-label">{{
                    c.matchType === "message" ? "正文命中" : "标题命中"
                  }}</span>
                  <span class="ai-history-excerpt">{{ c.excerpt }}</span>
                </template></button
              ><button
                class="ai-rename"
                aria-label="重命名会话"
                @click="rename(c.id, c.title)"
              >
                <AppIcon name="edit" :size="14" /></button
              ><button
                class="ai-rename"
                aria-label="删除会话"
                @click="remove(c.id)"
              >
                <AppIcon name="delete" :size="14" />
              </button>
            </div>
            <div
              v-if="
                !filtered.length &&
                !ai.checking &&
                !searchPending &&
                !ai.historyLoading &&
                !ai.historyError &&
                !ai.historyChanged
              "
              class="ai-history-empty"
              role="status"
            >
              {{ search ? "没有匹配的对话" : "暂无对话" }}
            </div>
            <AiHistoryStatus
              :pending="searchPending"
              :loading="ai.historyLoading"
              :changed="ai.historyChanged"
              :error="ai.historyError"
              :has-more="ai.historyHasMore"
              :legacy="!ai.historySupported"
              @more="ai.loadMoreHistory"
              @refresh="ai.refreshHistory"
              @retry="retryHistory"
            />
          </div>
        </template>
        <p v-else class="ai-history-guest muted small">登录后保存和管理对话</p>
        <div class="ai-history-footer">
          <RouterLink to="/" class="ai-back-to-learning">
            <AppIcon name="arrow-left" :size="17" /><span>返回学习</span>
          </RouterLink>
          <div id="ai-sidebar-account" class="ai-account-slot"></div>
        </div></div
    ></Teleport>
    <AppDialog v-model:open="historyOpen" label="会话列表" side="left">
      <section class="ai-history-drawer">
        <header>
          <strong>对话</strong
          ><button
            class="icon-button"
            aria-label="关闭会话列表"
            @click="historyOpen = false"
          >
            <AppIcon name="close" />
          </button>
        </header>
        <template v-if="ai.user"
          ><button
            class="ai-new-chat"
            @click="
              fresh();
              historyOpen = false;
            "
          >
            <AppIcon name="edit" />新对话</button
          ><label class="ai-history-search"
            ><AppIcon name="search" /><input
              v-model="search"
              aria-label="搜索会话"
              placeholder="搜索对话"
              maxlength="100"
          /></label>
          <p v-if="ai.conversations.length" class="ai-history-label">
            近期对话
          </p>
          <div
            ref="drawerHistory"
            class="ai-history-items"
            @scroll.passive="historyScrolled"
          >
            <div
              v-for="c in filtered"
              :key="c.id"
              class="ai-history-row"
              :class="{
                selected: ai.current?.id === c.id,
                'is-search-result': ai.historySupported && !!search.trim(),
              }"
            >
              <button
                :aria-label="c.title"
                @click="
                  openConversation(
                    c.id,
                    c.matchType === 'message' ? c.messageId : undefined,
                  )
                "
              >
                <span class="ai-history-title">{{ c.title }}</span>
                <template
                  v-if="ai.historySupported && search.trim() && c.matchType"
                >
                  <span class="ai-history-match-label">{{
                    c.matchType === "message" ? "正文命中" : "标题命中"
                  }}</span>
                  <span class="ai-history-excerpt">{{ c.excerpt }}</span>
                </template></button
              ><button
                class="icon-button"
                aria-label="重命名会话"
                @click="rename(c.id, c.title)"
              >
                <AppIcon name="edit" :size="16" /></button
              ><button
                class="icon-button"
                aria-label="删除会话"
                @click="remove(c.id)"
              >
                <AppIcon name="delete" :size="16" />
              </button>
            </div>
            <div
              v-if="
                !filtered.length &&
                !ai.checking &&
                !searchPending &&
                !ai.historyLoading &&
                !ai.historyError &&
                !ai.historyChanged
              "
              class="ai-history-empty"
              role="status"
            >
              {{ search ? "没有匹配的对话" : "暂无对话" }}
            </div>
            <AiHistoryStatus
              :pending="searchPending"
              :loading="ai.historyLoading"
              :changed="ai.historyChanged"
              :error="ai.historyError"
              :has-more="ai.historyHasMore"
              :legacy="!ai.historySupported"
              @more="ai.loadMoreHistory"
              @refresh="ai.refreshHistory"
              @retry="retryHistory"
            />
          </div>
        </template>
        <p v-else class="ai-history-guest muted small">登录后保存和管理对话</p>
        <div class="ai-history-footer">
          <RouterLink
            to="/"
            class="ai-back-to-learning"
            @click="historyOpen = false"
          >
            <AppIcon name="arrow-left" :size="17" /><span>返回学习</span>
          </RouterLink>
          <div id="ai-drawer-account" class="ai-account-slot"></div>
        </div>
      </section>
    </AppDialog>
    <Teleport
      v-if="historyTarget && ai.user"
      :to="historyOpen ? '#ai-drawer-account' : '#ai-sidebar-account'"
    >
      <div class="ai-sidebar-account" @keydown="accountKeydown">
        <div v-if="accountOpen" class="ai-account ai-account-menu">
          <div class="ai-account-usage">
            <strong>{{ ai.user.username }}</strong><span
              >今日 {{ ai.usage.consumed.toLocaleString() }} /
              {{ ai.usage.limit.toLocaleString() }} tokens</span
            ><span v-if="ai.usage.reserved"
              >预留 {{ ai.usage.reserved.toLocaleString() }}</span
            >
          </div>
          <RouterLink to="/settings">AI 设置</RouterLink>
          <button @click="openAccountNotes">我的笔记</button>
          <button @click="openPassword">修改密码</button>
          <button
            v-if="ai.messages.length"
            @click="
              exportChat();
              accountOpen = false;
            "
          >
            导出对话
          </button>
          <RouterLink v-if="ai.user.role === 'admin'" to="/admin"
            >题库维护</RouterLink
          >
          <button @click="logout">退出登录</button>
        </div>
        <button
          class="ai-account-trigger"
          aria-label="账号与额度"
          :aria-expanded="accountOpen"
          @click="toggleAccount"
        >
          <span class="ai-account-avatar"
            ><AppIcon name="profile" :size="18" /></span
          ><span class="ai-account-name">{{ ai.user.username }}</span
          ><AppIcon name="more" :size="18" />
        </button>
      </div>
    </Teleport>
    <div
      v-if="
        !ready ||
        lookingUp ||
        ai.checking ||
        (ai.busy && !ai.current && !!route.params.id)
      "
      class="ai-loading"
      role="status"
    >
      正在读取对话…
    </div>
    <div v-else-if="!ai.user" class="ai-auth">
      <div class="ai-auth-intro">
        <span class="ai-glyph"><AppIcon name="chat" :size="27" /></span>
        <h1>AI 学习助手</h1>
        <p>解释知识点，复盘项目，生成你需要的练习。</p>
      </div>
      <form class="ai-login" @submit.prevent="login">
        <h2>{{ registering ? "加入学习空间" : "登录 AI 学习空间" }}</h2>
        <label
          >用户名<input
            v-model="loginName"
            :id="`${authFormId}-username`"
            name="username"
            autocomplete="username"
            autocapitalize="none"
            autocorrect="off"
            :spellcheck="false"
            enterkeyhint="next"
            required
            :minlength="registering ? 2 : 1"
            maxlength="80"
        /></label>
        <div class="ai-auth-field">
          <label :for="`${authFormId}-password`">密码</label>
          <div class="ai-password-field">
            <input
              v-model="password"
              :id="`${authFormId}-password`"
              name="password"
              :type="passwordVisible ? 'text' : 'password'"
              :autocomplete="registering ? 'new-password' : 'current-password'"
              autocapitalize="none"
              autocorrect="off"
              :spellcheck="false"
              :enterkeyhint="registering ? 'next' : 'go'"
              :aria-describedby="
                registering ? `${authFormId}-password-hint` : undefined
              "
              required
              maxlength="200"
              :minlength="registering ? 12 : 1"
            />
            <button
              type="button"
              class="ai-password-toggle"
              :aria-label="passwordVisible ? '隐藏密码' : '显示密码'"
              :aria-pressed="passwordVisible"
              :disabled="ai.busy"
              @click="togglePassword"
            >
              {{ passwordVisible ? "隐藏" : "显示" }}
            </button>
          </div>
          <p
            v-if="registering"
            :id="`${authFormId}-password-hint`"
            class="muted small"
          >
            至少 12 个字符
          </p>
        </div>
        <label v-if="registering"
          >邀请码<input
            v-model="invitation"
            name="invitation"
            required
            autocomplete="off"
            autocapitalize="none"
            autocorrect="off"
            :spellcheck="false"
            enterkeyhint="go"
            minlength="16"
            maxlength="160"
        /></label>
        <p v-if="ai.error" class="ai-error" role="alert">{{ ai.error }}</p>
        <button type="submit" class="button button-primary" :disabled="ai.busy">
          {{
            ai.busy
              ? registering
                ? "正在创建…"
                : "正在登录…"
              : registering
                ? "创建账号"
                : "登录"
          }}</button><button
          type="button"
          class="ai-text-button"
          :disabled="ai.busy"
          @click="toggleRegistration"
        >
          {{ registering ? "已有账号，去登录" : "使用邀请码注册" }}</button
        ><RouterLink v-if="!registering" to="/recover" class="ai-auth-back"
          >忘记密码</RouterLink
        ><RouterLink to="/library" class="ai-auth-back"
          >继续浏览题库</RouterLink
        >
      </form>
    </div>
    <div v-else-if="lookupError" class="ai-loading" role="alert">
      <p>暂时无法查找这份作答的点评。{{ lookupError }}</p>
      <button class="button button-small" @click="recoverPracticeAssessment">
        重新查找点评
      </button>
    </div>
    <template v-else>
      <div ref="transcript" class="ai-transcript" @scroll.passive="onScroll">
        <div class="ai-conversation-width">
          <div
            v-if="ai.historySupported && ai.hasOlderMessages"
            class="ai-message-pages"
          >
            <button
              :disabled="!!ai.messageLoading"
              @click="pageMessages('older')"
            >
              {{ ai.messageLoading === "older" ? "正在读取…" : "加载更早消息" }}
            </button>
          </div>
          <p v-if="ai.messageError" class="ai-message-page-error" role="alert">
            {{ ai.messageError }}
          </p>
          <section v-if="!ai.messages.length && !ai.active" class="ai-welcome">
            <span class="ai-glyph"><AppIcon name="chat" :size="30" /></span>
            <h1>
              {{
                contextQuestion
                  ? "这道题，哪里还不清楚？"
                  : "有什么想深入聊聊？"
              }}
            </h1>
            <p>
              {{
                contextQuestion
                  ? contextQuestion.prompt
                  : "从一个知识点、一段代码，或你的项目开始。"
              }}
            </p>
          </section>
          <form
            v-if="isInterview && !ai.messages.length"
            class="ai-interview-setup"
            @submit.prevent="send('chat', '开始模拟面试，请先问一个具体问题。')"
          >
            <label
              >主问题<select
                v-model.number="interviewOptions.mainQuestions"
                aria-label="主问题"
              >
                <option v-for="n in [2, 4, 6, 8]" :key="n" :value="n">
                  {{ n }} 道
                </option>
              </select></label
            >
            <label
              >每题最多追问<select
                v-model.number="interviewOptions.followups"
                aria-label="每题最多追问"
              >
                <option v-for="n in [0, 1, 2, 3]" :key="n" :value="n">
                  {{ n }} 次
                </option>
              </select></label
            >
            <label
              >时长<select
                v-model.number="interviewOptions.minutes"
                aria-label="时长"
              >
                <option v-for="n in [5, 10, 20, 30, 45]" :key="n" :value="n">
                  {{ n }} 分钟
                </option>
              </select></label
            >
            <p class="muted small">
              按回答决定追问深度，结束后集中给出逐题点评。
            </p>
          </form>
          <article
            v-for="message in ai.messages"
            :key="message.id"
            :id="'ai-message-' + message.id"
            :data-message-id="message.id"
            class="ai-message"
            :class="[
              'ai-message-' + message.role,
              { 'ai-message-highlight': highlightedMessage === message.id },
            ]"
          >
            <div v-if="message.role === 'user'" class="ai-user-text">
              {{ message.text }}
            </div>
            <template v-else
              ><AiInterviewReport
                v-if="message.report"
                :report="message.report"
              />
              <div v-if="message.interviewStep" class="ai-question-step">
                第 {{ message.interviewStep.main }} 组{{
                  message.interviewStep.followup
                    ? " · 追问 " + message.interviewStep.followup
                    : " · 主问题"
                }}
              </div>
              <div v-if="message.result" class="ai-assessment">
                <template v-if="message.result.progress">
                  <h3>与上次作答对比</h3>
                  <p v-if="!message.result.progress.length">
                    上次点评没有必改项。
                  </p>
                  <div
                    v-for="(item, index) in message.result.progress"
                    :key="index"
                    class="ai-improvement"
                  >
                    <span>{{ item.resolved ? "已补上" : "仍需练习" }}</span>
                    <div>
                      <strong>{{ item.point }}</strong>
                      <blockquote v-if="item.evidence">
                        {{ item.evidence }}
                      </blockquote>
                      <p>{{ item.reason }}</p>
                    </div>
                  </div>
                </template>
                <h3 v-if="currentCovered(message.result).length">已经答到</h3>
                <div
                  v-for="(point, index) in currentCovered(message.result)"
                  :key="index"
                >
                  <blockquote>{{ point.quote }}</blockquote>
                  <p>{{ point.comment }}</p>
                </div>
                <template v-if="currentImprovements(message.result).length">
                  <h3>
                    {{
                      message.result.progress ? "本次新增的改进项" : "需要改进"
                    }}
                  </h3>
                  <div
                    v-for="point in currentImprovements(message.result)"
                    :key="point.type + ':' + point.point"
                    class="ai-improvement"
                  >
                    <span>{{ point.type }}</span>
                    <div>
                      <strong>{{ point.point }}</strong>
                      <p>{{ point.reason }}</p>
                    </div>
                  </div>
                </template>
                <template
                  v-if="
                    message.result.improvements.some(
                      (point) => point.type === '拓展',
                    )
                  "
                >
                  <h3>进一步练习</h3>
                  <div
                    v-for="point in message.result.improvements.filter(
                      (point) => point.type === '拓展',
                    )"
                    :key="point.point"
                    class="ai-improvement"
                  >
                    <span>{{ point.type }}</span>
                    <div>
                      <strong>{{ point.point }}</strong>
                      <p>{{ point.reason }}</p>
                    </div>
                  </div>
                </template>
                <div class="ai-dimensions">
                  <span
                    v-for="d in message.result.dimensions"
                    :key="d.name"
                    :title="d.reason"
                    >{{ d.name }} · {{ d.level }}</span
                  >
                </div>
                <h3>可以这样回答</h3>
              </div>
              <AiMarkdown v-if="!message.report" :text="message.text" />
              <AiAssessmentRevision
                v-if="message.result && ai.current"
                :conversation-id="ai.current.id"
                :message-id="message.id"
                @submitted="revisionSubmitted"
              />
              <div class="ai-message-actions">
                <button @click="copy(message.id, message.text)">
                  <AppIcon name="copy" :size="15" />{{
                    copied === message.id ? "已复制" : "复制"
                  }}</button
                ><button
                  v-if="!isInterview || interviewFinished"
                  @click="note(message.id, message.text)"
                >
                  <AppIcon name="document" :size="15" />{{
                    savedNote === message.id ? "已保存" : "保存笔记"
                  }}</button
                ><button
                  v-if="message.result"
                  @click="
                    send('followup', '围绕我的回答继续考我，只提出一道追问。')
                  "
                >
                  继续考我
                </button>
              </div>
              <div v-if="message.result" class="ai-next-question">
                <span>下一步</span>
                <p>{{ message.result.followup }}</p>
              </div></template
            >
          </article>
          <article
            v-if="displayedStreaming"
            class="ai-message ai-message-assistant"
          >
            <AiMarkdown :text="displayedStreaming" /><span
              v-if="ai.active"
              class="ai-stream-dot"
            ></span>
          </article>
          <div
            v-if="ai.active && !displayedStreaming && !ai.hasNewerMessages"
            class="ai-thinking"
            role="status"
          >
            <span></span
            >{{ ai.run?.status === "queued" ? "正在等待回复" : "正在整理回答" }}
          </div>
          <div v-if="ai.resultReadPending" class="ai-run-notice" role="status">
            点评已完成，正在等待读取已保存的结果。
            <button
              type="button"
              class="button button-small"
              @click="ai.recoverResult()"
            >
              读取已保存的点评
            </button>
          </div>
          <p
            v-if="
              recoveredMatch &&
              recoveredMatch.runId !== ai.run?.id &&
              ['outcome_unknown', 'failed', 'canceled'].includes(
                recoveredMatch.status,
              )
            "
            class="ai-run-notice"
            role="status"
          >
            上次点评未完成。{{ recoveredMatch.error }}
          </p>
          <p
            v-if="
              !ai.hasNewerMessages &&
              ai.run &&
              ['failed', 'outcome_unknown', 'canceled'].includes(ai.run.status)
            "
            class="ai-run-notice"
            role="status"
          >
            {{
              ai.run.status === "canceled"
                ? "已停止回复，已接收的内容保留在这里。"
                : ai.run.status === "outcome_unknown" &&
                    ai.run.kind === "assess"
                  ? "本次点评结果未确认，用量待核实。" + (ai.run.error || "")
                  : ai.run.error || "回复未完成，请稍后重试。"
            }}
          </p>
          <div
            v-if="ai.historySupported && ai.hasNewerMessages"
            class="ai-message-pages"
          >
            <button
              :disabled="!!ai.messageLoading"
              @click="pageMessages('newer')"
            >
              {{ ai.messageLoading === "newer" ? "正在读取…" : "加载较新消息" }}
            </button>
          </div>
        </div>
      </div>
      <div class="ai-composer-area">
        <div class="ai-conversation-width">
          <button
            v-if="newContent || ai.hasNewerMessages"
            class="ai-jump"
            @click="returnLatest"
          >
            回到最新回复
          </button>
          <div v-if="!ai.messages.length" class="ai-starters">
            <button
              v-for="example in examples"
              :key="example.title"
              @click="
                example.text
                  ? ((text = example.text), input?.focus())
                  : router.push('/generate')
              "
            >
              <AppIcon :name="example.icon" :size="17" />{{ example.title }}
            </button>
          </div>
          <p v-if="ai.error" class="ai-error" role="alert">{{ ai.error }}</p>
          <p v-if="contextNotice" class="ai-context-notice" role="status">
            {{ contextNotice }}
          </p>
          <p v-if="ai.memoryActive" class="ai-context-notice" role="status">
            正在整理对话记忆。<button @click="openMemory">查看进度</button>
          </p>
          <p
            v-else-if="ai.automaticMemoryNotice"
            class="ai-context-notice"
            role="status"
          >
            {{ ai.automaticMemoryNotice
            }}<button @click="openMemory">查看对话记忆</button>
          </p>
          <div
            class="ai-composer"
            @focusin="focusInput"
            @focusout="composerBlur"
          >
            <details
              v-if="props.quote || ai.current?.context.quote"
              class="ai-quote"
            >
              <summary>引用的内容</summary>
              <blockquote>
                {{ props.quote || ai.current?.context.quote }}
              </blockquote>
            </details>
            <div v-if="contextQuestion" class="ai-context-chips">
              <button @click="contextOpen = !contextOpen">
                <AppIcon name="document" :size="14" />当前题目</button
              ><span v-if="linkedAnswer">我的回答</span
              ><button
                v-if="!ai.current && !embedded"
                aria-label="移除关联题目"
                @click="questionId = ''"
              >
                ×
              </button>
            </div>
            <textarea
              ref="input"
              v-model="text"
              name="message"
              inputmode="text"
              enterkeyhint="enter"
              autocomplete="off"
              aria-label="给 AI 发送消息"
              :placeholder="ai.enabled ? '输入你的问题…' : 'AI 服务尚未启用'"
              rows="2"
              maxlength="8000"
              :disabled="
                !ai.enabled ||
                interviewFinished ||
                ai.busy ||
                ai.memoryActive ||
                ai.conversationUnavailable
              "
              @compositionstart="compositionStart"
              @compositionend="compositionEnd"
              @change="compositionChange"
              @keydown="keydown"
            ></textarea>
            <div class="ai-composer-tools">
              <RouterLink to="/generate"
                ><AppIcon name="experiment" :size="17" />生成练习</RouterLink
              ><button
                v-if="
                  contextQuestion &&
                  !isInterview &&
                  !(
                    embedded &&
                    initialAction === 'assess' &&
                    (recoveredMatch?.status === 'succeeded' ||
                      ai.messages.some((m) => m.result))
                  )
                "
                :disabled="
                  ai.active || ai.memoryActive || ai.sending || !linkedAnswer
                "
                @click="
                  send(
                    'assess',
                    '请点评我的回答，依据原文指出已经答到的要点和需要补充的内容。',
                  )
                "
              >
                点评回答</button
              ><button
                v-if="ai.messages.length > 2 && !isInterview"
                :disabled="ai.active || ai.memoryActive || ai.sending"
                @click="
                  send(
                    'recap',
                    '请复盘这次对话，提炼已讲清和需要独立验证的知识点。',
                  )
                "
              >
                复盘</button
              ><button
                v-if="ai.active"
                class="ai-send"
                aria-label="停止回复"
                @click="ai.cancel"
              >
                <AppIcon name="pause" :size="18" /></button
              ><button
                v-else
                class="ai-send"
                aria-label="发送消息"
                :disabled="
                  !text.trim() ||
                  ai.sending ||
                  !ai.enabled ||
                  ai.busy ||
                  ai.memoryActive ||
                  ai.conversationUnavailable
                "
                @click="send()"
              >
                <AppIcon name="send" :size="19" />
              </button>
            </div>
          </div>
          <p v-if="!ai.enabled || contextQuestion" class="ai-composer-note">
            {{ ai.enabled ? "" : "模型配置完成后即可交流。"
            }}<RouterLink v-if="!ai.enabled" to="/settings">前往设置</RouterLink
            ><template v-if="contextQuestion"
              >对话已关联题目与当前回答。</template
            >
          </p>
        </div>
      </div>
    </template>
    <AiMemoryPanel
      v-if="ai.memorySupported && ai.user && memoryConversationId"
      :key="ai.user.id + ':' + memoryConversationId"
      v-model:open="memoryOpen"
      :owner-id="ai.user.id"
      :conversation-id="memoryConversationId"
      @source="openMemorySource"
    />
    <AppDialog v-model:open="notesOpen" label="我的笔记">
      <aside class="ai-context-panel">
        <header>
          <strong>我的笔记</strong
          ><button
            class="icon-button"
            aria-label="关闭笔记"
            @click="notesOpen = false"
          >
            <AppIcon name="close" />
          </button>
        </header>
        <p v-if="!notes.length" class="muted">
          保存对话回复后，可以在这里回顾。
        </p>
        <p v-if="ai.error" class="ai-error" role="alert">{{ ai.error }}</p>
        <details v-for="item in notes" :key="item.id" class="ai-saved-note">
          <summary>{{ item.title }}</summary>
          <form
            v-if="noteDraft?.id === item.id"
            class="ai-note-editor"
            @submit.prevent="saveNote"
          >
            <label
              >笔记名称<input
                v-model="noteDraft.title"
                required
                maxlength="120" /></label
            ><label
              >笔记内容<textarea
                v-model="noteDraft.content"
                required
                maxlength="60000"
                rows="10"
              /></label
            ><button class="button button-small">保存修改</button
            ><button
              type="button"
              class="ai-text-button"
              @click="noteDraft = undefined"
            >
              取消
            </button>
          </form>
          <AiMarkdown v-else :text="item.content" /><button
            class="ai-text-button"
            @click="copy(item.id, item.content)"
          >
            {{ copied === item.id ? "已复制" : "复制笔记" }}</button
          ><button class="ai-text-button" @click="noteDraft = { ...item }">
            编辑</button
          ><button class="ai-text-button" @click="deleteNote(item.id)">
            删除
          </button>
        </details>
      </aside>
    </AppDialog>
    <AppDialog
      v-if="contextQuestion"
      v-model:open="contextOpen"
      label="关联题目"
    >
      <aside class="ai-context-panel">
        <header>
          <strong>关联题目</strong
          ><button
            class="icon-button"
            aria-label="关闭题目"
            @click="contextOpen = false"
          >
            <AppIcon name="close" />
          </button>
        </header>
        <span class="muted small">版本 {{ contextQuestion.version || 1 }}</span>
        <h2>{{ contextQuestion.prompt }}</h2>
        <h3 v-if="linkedAnswer">我的回答</h3>
        <p class="ai-context-answer">{{ linkedAnswer }}</p>
        <RouterLink
          class="button"
          :to="{ path: '/practice', query: { question: contextQuestion.id } }"
          >返回练习</RouterLink
        >
      </aside>
    </AppDialog>
  </div>
</template>
<style>
.app-shell.is-ai {
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  height: 100dvh;
  min-height: 0;
  overflow: hidden;
}
.app-shell.is-ai .workspace {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  margin-left: 260px;
}
.app-shell.is-ai .topbar,
.app-shell.is-ai .page-footer {
  display: none;
}
.app-shell.is-ai .main-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  width: 100%;
  margin: 0;
  padding: 0;
  max-width: none;
  overflow: hidden;
}
.app-shell.is-ai .sidebar {
  width: 260px;
  height: 100dvh;
  min-height: 0;
  overflow: hidden;
  padding: 20px 14px 12px;
  gap: 0;
  background: #f3f5f0;
}
.ai-back-to-learning {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 44px;
  padding: 8px 11px;
  font-size: 0.8125rem;
  color: var(--muted);
  border-radius: 8px;
  flex-shrink: 0;
}
.ai-back-to-learning:hover {
  color: var(--primary);
  background: #edf1e8;
}
.ai-page {
  height: 100%;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  background: #fafbf8;
}
.ai-password-dialog {
  width: min(430px, calc(100% - 32px));
  margin: auto;
  padding: 24px;
  display: grid;
  gap: 18px;
  align-self: center;
}
.ai-password-dialog header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.ai-password-dialog h2 {
  font-size: 1.125rem;
}
.ai-password-dialog label {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ai-password-dialog input,
.ai-note-editor input,
.ai-note-editor textarea {
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: white;
  min-width: 0;
  max-width: 100%;
  font-size: 1rem;
  min-height: 44px;
}
.ai-note-editor {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin: 16px 0;
}
.ai-note-editor label {
  display: flex;
  gap: 8px;
  flex-direction: column;
  width: 100%;
}
.ai-saved-note > .ai-text-button {
  margin: 8px 14px 0 0;
}
.ai-interview-setup {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  margin: 0 auto 26px;
  max-width: 600px;
}
.ai-interview-setup label {
  display: flex;
  flex: 1;
  min-width: 120px;
  flex-direction: column;
  gap: 8px;
  font-size: 0.875rem;
}
.ai-interview-setup select {
  background: white;
  border: 1px solid var(--border);
  padding: 10px;
  border-radius: 8px;
}
.ai-interview-setup p {
  flex-basis: 100%;
}
.ai-quote {
  font-size: 0.8125rem;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
}
.ai-quote summary {
  cursor: pointer;
}
.ai-quote blockquote {
  margin: 10px 0 0;
  padding-left: 12px;
  border-left: 2px solid var(--border);
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
}
.ai-embedded .ai-auth {
  padding: 24px;
}
.ai-page.is-empty .ai-composer-area {
  padding-top: 12px;
}
.is-ai #ai-history-slot {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.is-ai .brand {
  margin-bottom: 22px;
  padding: 0 10px;
  gap: 9px;
  flex-shrink: 0;
}
.is-ai .brand > img {
  width: 30px;
  height: 30px;
}
.is-ai .brand strong {
  font-size: 1.25rem;
  letter-spacing: 0.03em;
}
.is-ai .brand strong span {
  display: none;
}
.ai-header {
  height: 66px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 30px;
}
.ai-header > strong {
  font-size: 0.9375rem;
  font-weight: 550;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ai-header-actions {
  display: flex;
  gap: 5px;
  align-items: center;
  margin-left: auto;
  flex-shrink: 0;
}
.ai-memory-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  font: inherit;
  font-size: 0.8125rem;
  color: var(--primary);
}
.ai-memory-trigger:hover {
  background: #eaf0e6;
}
.ai-context-notice {
  margin: 0 0 8px;
  color: var(--muted);
  font-size: 0.8125rem;
  line-height: 1.5;
}
.ai-context-notice button {
  border: 0;
  background: transparent;
  color: var(--primary);
  font: inherit;
  padding: 4px;
}
.ai-header .icon-button {
  width: 38px;
  height: 38px;
}
.ai-mobile-history {
  display: none !important;
}
.ai-header-new-chat {
  display: none;
  align-items: center;
  gap: 7px;
  min-height: 44px;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--primary);
  font-size: 0.875rem;
  white-space: nowrap;
}
.ai-header-new-chat:hover {
  background: #eaf0e6;
}
.ai-transcript {
  flex: 1;
  overflow: auto;
  min-height: 0;
  scrollbar-gutter: stable;
}
.ai-conversation-width {
  width: min(100% - 64px, 760px);
  margin: 0 auto;
}
.ai-welcome {
  padding: clamp(48px, 12vh, 140px) 0 24px;
  text-align: center;
}
.ai-glyph {
  display: inline-flex;
  width: 52px;
  height: 52px;
  align-items: center;
  justify-content: center;
  color: var(--primary);
  border-radius: 16px;
  background: #eaf0e6;
  margin-bottom: 24px;
}
.ai-welcome h1 {
  font-size: clamp(1.5rem, 2.6vw, 2rem);
  font-weight: 550;
  letter-spacing: -0.03em;
  line-height: 1.5;
}
.ai-welcome p {
  color: #778078;
  font-size: 1rem;
  margin: 16px auto 0;
  max-width: 580px;
  line-height: 1.9;
}
.ai-message {
  margin: 24px 0 38px;
}
.ai-message-user {
  display: flex;
  justify-content: flex-end;
  margin-top: 32px;
  margin-bottom: 28px;
}
.ai-user-text {
  background: #edf0e8;
  border-radius: 18px 18px 5px 18px;
  padding: 12px 18px;
  max-width: 90%;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.8;
}
.ai-message-actions {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 18px;
}
.ai-message-actions button,
.ai-text-button,
.ai-composer-tools > a,
.ai-composer-tools > button:not(.ai-send) {
  background: none;
  border: 0;
  padding: 4px 0;
  font-size: 0.875rem;
  color: #748077;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.ai-message-actions button:hover,
.ai-text-button:hover {
  color: var(--primary);
}
.ai-composer-area {
  padding: 10px 0 8px;
  flex-shrink: 0;
  position: relative;
}
.ai-composer {
  background: white;
  border: 1px solid #dce2d7;
  border-radius: 20px;
  box-shadow: 0 3px 15px #263b3207;
  overflow: hidden;
}
.ai-composer:focus-within {
  border-color: #8da58b;
  box-shadow: 0 0 0 2px #e9efdf;
}
.ai-composer textarea {
  display: block;
  width: 100%;
  min-height: 72px;
  max-height: 180px;
  padding: 17px 20px 8px;
  resize: none;
  background: none;
  border: 0;
  outline: none;
  color: var(--text);
  font-size: 1rem;
  line-height: 1.7;
  box-shadow: none;
}
.ai-composer-tools {
  display: flex;
  gap: 18px;
  align-items: center;
  padding: 8px 14px 12px 20px;
}
.ai-composer-tools .ai-send {
  margin-left: auto;
  background: var(--primary);
  color: white;
  border: 0;
  border-radius: 10px;
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
}
.ai-send:disabled {
  background: #e8ece3;
  color: #9da79b;
  opacity: 1;
}
.ai-composer-note {
  font-size: 0.75rem;
  text-align: center;
  color: #8b958a;
  min-height: 24px;
  padding-top: 5px;
}
.ai-starters {
  display: flex;
  justify-content: center;
  gap: 10px;
  margin-bottom: 24px;
}
.ai-starters button {
  display: flex;
  gap: 7px;
  align-items: center;
  border: 1px solid #e3e7dd;
  border-radius: 10px;
  background: transparent;
  font-size: 0.875rem;
  padding: 9px 13px;
  color: #5f6d60;
}
.ai-starters button:hover {
  background: #eef2e8;
}
.ai-context-chips {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 12px 16px 0;
  font-size: 0.75rem;
}
.ai-context-chips button,
.ai-context-chips span {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  background: #eff3e9;
  border: 0;
  border-radius: 5px;
  padding: 4px 7px;
  color: #58704f;
}
.ai-jump {
  position: absolute;
  bottom: 100%;
  left: 50%;
  transform: translateX(-50%);
  border: 1px solid var(--border);
  border-radius: 20px;
  background: white;
  padding: 6px 15px;
  box-shadow: 0 2px 12px #0001;
  font-size: 0.875rem;
}
.ai-side-history {
  min-height: 0;
  display: flex;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
}
.ai-new-chat {
  display: flex;
  gap: 10px;
  align-items: center;
  border: 1px solid #dce3d7;
  border-radius: 8px;
  background: #fff;
  padding: 10px 13px;
  font-size: 0.875rem;
  text-align: left;
  width: 100%;
  color: var(--primary);
  font-weight: 500;
  min-height: 44px;
  flex-shrink: 0;
}
.ai-new-chat:hover {
  background: #fafcf8;
  border-color: #bccdb8;
}
.ai-history-search {
  display: flex;
  gap: 8px;
  align-items: center;
  margin: 8px 0 20px;
  min-height: 44px;
  padding: 0 12px;
  flex-shrink: 0;
  color: #87917f;
  border: 1px solid #e0e6dc;
  border-radius: 8px;
  background: #ffffff80;
}
.ai-history-search:focus-within {
  border-color: #a6bca0;
  outline: 2px solid #b9cdb066;
  outline-offset: 1px;
  background: #fff;
}
.ai-history-search input {
  border: 0;
  outline: 0;
  min-width: 0;
  width: 100%;
  background: none;
  font-size: 1rem;
  color: var(--text);
}
.ai-history-label {
  font-size: 0.75rem;
  color: #84907c;
  margin-bottom: 8px;
  padding-left: 10px;
  flex-shrink: 0;
}
.ai-history-items {
  overflow: auto;
  min-height: 0;
  flex: 1;
  overscroll-behavior: contain;
  padding-bottom: 8px;
}
.ai-history-empty {
  padding: 20px 10px;
  color: var(--muted);
  font-size: 0.8125rem;
  line-height: 1.8;
  text-align: center;
}
.ai-history-footer {
  margin-top: auto;
  flex-shrink: 0;
  border-top: 1px solid #dce4d7;
  padding-top: 8px;
}
.ai-history-row {
  display: flex;
  align-items: center;
  border-radius: 7px;
  min-height: 39px;
  padding-right: 5px;
}
.ai-history-row:hover,
.ai-history-row.selected {
  background: #e9eee3;
}
.ai-history-row > button:first-child {
  border: 0;
  background: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
  text-align: left;
  font-size: 0.875rem;
  padding: 9px 10px;
  color: #55614e;
}
.ai-history-title {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ai-history-row.is-search-result > button:first-child {
  white-space: normal;
}
.ai-history-match-label {
  display: block;
  color: var(--muted);
  font-size: 0.6875rem;
  margin-top: 3px;
}
.ai-history-excerpt {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--muted);
}
.ai-message-pages {
  display: flex;
  justify-content: center;
  margin: 12px 0 22px;
}
.ai-message-pages button {
  min-height: 44px;
  border: 1px solid var(--border);
  background: #fff;
  color: var(--primary);
  border-radius: 8px;
  padding: 9px 16px;
  font-size: 0.8125rem;
}
.ai-message-page-error {
  color: var(--danger);
  font-size: 0.8125rem;
  margin: 12px 0;
}
.ai-message-highlight {
  outline: 2px solid #aec39e;
  outline-offset: 5px;
  border-radius: 8px;
  background: #eef4e8;
}
.ai-history-row .ai-rename {
  display: none;
  background: none;
  border: 0;
  padding: 4px;
  color: #7a8871;
}
.ai-history-row:hover .ai-rename,
.ai-history-row:focus-within .ai-rename {
  display: inline-flex;
}
.ai-history-drawer {
  width: min(85vw, 320px);
  height: 100dvh;
  background: #f3f5f0;
  padding: 20px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  padding-bottom: max(16px, env(safe-area-inset-bottom));
}
.ai-history-drawer > header {
  flex-shrink: 0;
}
.ai-history-drawer .ai-history-row,
.ai-history-drawer .ai-history-row > button:first-child {
  min-height: 44px;
}
.ai-history-drawer .icon-button {
  width: 44px;
  height: 44px;
  flex-shrink: 0;
}
.ai-history-guest {
  padding: 12px 10px;
  line-height: 1.8;
}
.ai-account-slot {
  flex-shrink: 0;
}
.ai-sidebar-account {
  position: relative;
}
.ai-account-trigger {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 48px;
  gap: 10px;
  padding: 6px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  text-align: left;
}
.ai-account-trigger:hover,
.ai-account-trigger[aria-expanded="true"] {
  background: #e9eee3;
}
.ai-account-avatar {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  border-radius: 50%;
  background: #e4ebdf;
  color: var(--primary);
}
.ai-account-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.875rem;
}
.ai-sidebar-account .ai-account-menu {
  position: absolute;
  z-index: 2;
  bottom: calc(100% + 6px);
  left: 0;
  right: 0;
  max-height: min(470px, calc(100dvh - 240px));
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 8px 24px #263a2514;
  background: #fff;
}
.ai-account-menu > button,
.ai-account-menu > a {
  display: flex;
  align-items: center;
  min-height: 44px;
  padding: 9px 10px;
  border-radius: 6px;
  text-align: left;
  font-size: 0.875rem;
}
.ai-account-menu > button:hover,
.ai-account-menu > a:hover {
  background: #edf2e8;
}
.ai-account-usage {
  display: grid;
  gap: 6px;
  padding: 10px;
  margin-bottom: 4px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-size: 0.75rem;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.ai-account-usage strong {
  color: var(--text);
  font-size: 0.875rem;
}
.ai-history-drawer header,
.ai-context-panel header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 20px;
}
.ai-context-panel {
  margin-left: auto;
  width: min(440px, 100vw);
  height: 100dvh;
  background: #fff;
  padding: 26px;
  overflow: auto;
}
.ai-context-panel h2 {
  font-size: 1.15rem;
  line-height: 1.85;
  margin: 18px 0 28px;
}
.ai-context-answer {
  white-space: pre-wrap;
  margin: 12px 0 28px;
  line-height: 1.9;
}
.ai-loading {
  margin: auto;
  color: var(--muted);
}
.ai-auth {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 5vh 24px;
}
.ai-auth-intro {
  text-align: center;
  margin-bottom: 30px;
}
.ai-auth-intro h1 {
  font-size: 1.8rem;
  font-weight: 550;
}
.ai-auth-intro p {
  color: var(--muted);
  margin-top: 12px;
}
.ai-login {
  max-width: 380px;
  margin: auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  background: #fff;
  border: 1px solid var(--border);
  padding: 28px;
  border-radius: 18px;
}
.ai-login h2 {
  font-size: 1rem;
}
.ai-login label,
.ai-auth-field {
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-size: 0.875rem;
}
.ai-login input {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 12px;
  outline-color: #97b38c;
  min-height: 44px;
  font-size: 1rem;
  color: var(--text);
  background: #fff;
  -webkit-text-fill-color: var(--text);
  -webkit-appearance: none;
  appearance: none;
}
.ai-password-field {
  position: relative;
}
.ai-password-field input {
  padding-right: 68px;
}
.ai-password-toggle {
  position: absolute;
  top: 0;
  right: 4px;
  min-width: 56px;
  min-height: 44px;
  padding: 0 8px;
  border: 0;
  background: transparent;
  color: var(--primary);
  font-size: 0.875rem;
}
.ai-login .ai-text-button {
  justify-content: center;
}
.ai-auth-back {
  text-align: center;
  color: var(--muted);
  font-size: 0.875rem;
}
.ai-error {
  background: #fbf0e9;
  color: #96533c;
  border-radius: 8px;
  padding: 10px 14px;
  font-size: 0.875rem;
  margin: 8px 0;
  line-height: 1.6;
}
.ai-account {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 16px;
  padding: 12px 30px;
  border-bottom: 1px solid var(--border);
  font-size: 0.875rem;
  background: #f1f4ed;
}
.ai-account button {
  border: 0;
  background: none;
  color: var(--primary);
}
.ai-account a {
  color: var(--primary);
}
.ai-thinking {
  display: flex;
  gap: 10px;
  align-items: center;
  color: #798473;
  font-size: 0.875rem;
  padding-bottom: 28px;
}
.ai-thinking span,
.ai-stream-dot {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #8ca079;
  animation: ai-pulse 1.3s ease-in-out infinite;
}
.ai-stream-dot {
  margin-top: 10px;
}
.ai-run-notice {
  color: #8a765d;
  font-size: 0.875rem;
  padding: 12px 0 24px;
}
.ai-assessment h3 {
  margin: 26px 0 12px;
  font-size: 1rem;
}
.ai-assessment h3:first-child {
  margin-top: 0;
}
.ai-assessment blockquote {
  border-left: 3px solid #bdc9b4;
  margin: 12px 0;
  padding: 6px 14px;
  background: #f0f3eb;
  color: #6b7b60;
}
.ai-assessment p {
  font-size: 0.9375rem;
}
.ai-improvement {
  display: flex;
  gap: 12px;
  margin: 15px 0;
}
.ai-improvement > span {
  font-size: 0.75rem;
  white-space: nowrap;
  align-self: flex-start;
  color: #8a7046;
  background: #f5eddd;
  border-radius: 5px;
  padding: 2px 6px;
}
.ai-improvement strong {
  font-size: 0.9375rem;
}
.ai-improvement p {
  color: #6e7b65;
  margin-top: 4px;
}
.ai-dimensions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 24px 0;
}
.ai-dimensions span {
  font-size: 0.75rem;
  padding: 5px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.ai-next-question {
  border-top: 1px solid var(--border);
  padding-top: 16px;
  margin-top: 18px;
}
.ai-next-question > span {
  font-size: 0.75rem;
  color: var(--muted);
}
.ai-next-question p {
  margin-top: 6px;
  font-size: 0.9375rem;
}
@keyframes ai-pulse {
  50% {
    opacity: 0.35;
  }
}
@media (prefers-reduced-motion: reduce) {
  .ai-thinking span,
  .ai-stream-dot {
    animation: none;
  }
}
@media (max-width: 1199px) {
  .ai-mobile-history {
    display: grid !important;
  }
  .app-shell.is-ai .sidebar {
    display: none;
  }
  .app-shell.is-ai .workspace {
    margin-left: 0;
  }
  .ai-header-new-chat {
    display: inline-flex;
  }
}
@media (min-width: 1200px) {
  .ai-side-history .ai-history-search input {
    font-size: 0.875rem;
  }
}
@media (max-width: 700px) {
  .app-shell.is-ai {
    grid-template-rows: minmax(0, 1fr) auto;
  }
  .app-shell.is-ai .bottom-nav {
    position: static;
  }
  .app-shell.is-ai .workspace {
    padding: 0 !important;
  }
  .app-shell.is-ai .main-content {
    padding: 0 !important;
  }
  .ai-keyboard .app-shell.is-ai .bottom-nav {
    display: none;
  }
  .ai-header {
    height: 56px;
    padding: 0 12px;
    gap: 8px;
  }
  .ai-header .button-small {
    padding: 5px 8px;
    font-size: 0.75rem;
  }
  .ai-header-actions {
    gap: 0;
  }
  .ai-conversation-width {
    width: calc(100% - 36px);
  }
  .ai-welcome {
    padding: 65px 6px 28px;
  }
  .ai-welcome h1 {
    font-size: 1.5rem;
  }
  .ai-welcome p {
    font-size: 0.9375rem;
  }
  .ai-composer-area {
    padding: 6px 0 max(4px, env(safe-area-inset-bottom));
  }
  .app-shell.is-ai .ai-composer-area {
    padding-bottom: 12px;
  }
  .ai-keyboard .app-shell.is-ai .ai-composer-area {
    padding-bottom: max(8px, env(safe-area-inset-bottom));
  }
  .ai-interview-setup {
    gap: 10px;
  }
  .ai-interview-setup label {
    min-width: 0;
  }
  .ai-interview-setup select {
    min-width: 0;
    max-width: 100%;
    padding: 9px 6px;
    font-size: 1rem;
  }
  .ai-composer {
    border-radius: 17px;
  }
  .ai-composer-tools {
    gap: 14px;
    padding: 6px 12px 10px 14px;
  }
  .ai-composer-tools > a,
  .ai-composer-tools > button:not(.ai-send) {
    font-size: 0.8125rem;
  }
  .ai-composer textarea {
    padding: 14px 15px 7px;
    font-size: 1rem;
    min-height: 65px;
  }
  .ai-starters {
    gap: 7px;
    margin-bottom: 18px;
  }
  .ai-starters button {
    padding: 8px;
    font-size: 0.8125rem;
    gap: 5px;
  }
  .ai-starters .app-icon {
    font-size: 15px !important;
  }
  .ai-message {
    margin-bottom: 28px;
  }
  .ai-user-text {
    max-width: 94%;
    padding: 10px 14px;
  }
  .ai-auth {
    padding: 4vh 20px 24px;
  }
  .ai-auth-intro p {
    font-size: 0.875rem;
  }
  .ai-account {
    padding: 10px 18px;
  }
  .ai-context-panel {
    width: 100%;
    padding: 20px;
  }
  .ai-composer-note {
    font-size: 0.6875rem;
  }
  .ai-glyph {
    margin-bottom: 18px;
  }
  .ai-header-actions .icon-button {
    width: 34px;
  }
  .ai-login {
    padding: 24px;
  }
  .ai-assessment p {
    font-size: 1rem;
  }
}
</style>
