import { computed, onScopeDispose, ref } from "vue";
import { api, ApiError } from "../infrastructure/ai-client";
import type { AiRun } from "../../packages/contracts/ai";
import {
  memorySections,
  type ConversationMemory,
  type MemoryEstimate,
  type MemorySummary,
  type MemoryUpdate,
} from "../../packages/contracts/memory";

export function copySummary(value: MemorySummary | null): MemorySummary {
  return Object.fromEntries(
    memorySections.map((section) => [
      section,
      (value?.[section] || []).map((item) => ({
        text: item.text,
        sources: item.sources.map((source) => ({ ...source })),
      })),
    ]),
  ) as MemorySummary;
}

/** The scope belongs to one owner and one conversation; closed panels retain drafts. */
export function useConversationMemory(options: {
  conversationId: string;
  isCurrent: () => boolean;
  observeRun: (run: AiRun) => void;
}) {
  const memory = ref<ConversationMemory>(),
    background = ref(""),
    summaryDraft = ref<MemorySummary>(copySummary(null)),
    editing = ref(false),
    estimate = ref<MemoryEstimate>(),
    loading = ref(false),
    pending = ref(""),
    error = ref(""),
    notice = ref(""),
    conflict = ref(false);
  const backgroundDirty = computed(
    () => !!memory.value && background.value !== memory.value.fixedBackground,
  );
  const path = `/conversations/${encodeURIComponent(options.conversationId)}/memory`;
  const controllers = new Set<AbortController>();
  let disposed = false,
    readVersion = 0,
    readController: AbortController | undefined;
  let buildAttempt:
    { estimateId: string; version: number; key: string } | undefined;
  const valid = () => !disposed && options.isCurrent();
  async function request<T>(url: string, method = "GET", body?: unknown) {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      return await api<T>(url, {
        method,
        body,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
    } finally {
      controllers.delete(controller);
    }
  }
  function report(cause: unknown) {
    if (!valid()) return;
    conflict.value =
      cause instanceof ApiError && cause.code === "MEMORY_VERSION_CONFLICT";
    if (
      cause instanceof ApiError &&
      [
        "ESTIMATE_EXPIRED",
        "PROVIDER_CHANGED",
        "MEMORY_SOURCE_CHANGED",
      ].includes(cause.code || "")
    )
      estimate.value = undefined;
    error.value = conflict.value
      ? "记忆已在其他页面更新。刷新后可继续保存当前草稿。"
      : cause instanceof Error
        ? cause.message
        : "请求失败，请重试。";
  }
  function accept(value: ConversationMemory, preserveDraft = true) {
    const keepBackground = preserveDraft && backgroundDirty.value;
    memory.value = value;
    if (!keepBackground) background.value = value.fixedBackground;
    if (!editing.value) summaryDraft.value = copySummary(value.summary);
    if (value.latestRun) options.observeRun(value.latestRun);
  }
  async function load() {
    if (!valid()) return;
    const version = ++readVersion;
    readController?.abort();
    const controller = new AbortController();
    readController = controller;
    controllers.add(controller);
    loading.value = true;
    error.value = "";
    try {
      const value = await api<ConversationMemory>(path, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!valid() || version !== readVersion) return;
      accept(value);
      conflict.value = false;
      estimate.value = undefined;
    } catch (cause) {
      if (valid() && version === readVersion) report(cause);
    } finally {
      controllers.delete(controller);
      if (valid() && version === readVersion) loading.value = false;
    }
  }
  async function update(patch: Omit<MemoryUpdate, "version">, success: string) {
    if (
      !memory.value ||
      pending.value ||
      loading.value ||
      conflict.value ||
      !valid()
    )
      return false;
    const version = memory.value.version;
    pending.value = "save";
    error.value = notice.value = "";
    try {
      const value = await request<ConversationMemory>(path, "PUT", {
        version,
        ...patch,
      });
      if (!valid()) return false;
      // A submitted field was saved; other unsaved fields still belong to the user.
      if (
        patch.fixedBackground !== undefined &&
        background.value === patch.fixedBackground
      )
        background.value = value.fixedBackground;
      accept(value);
      estimate.value = undefined;
      notice.value = success;
      return true;
    } catch (cause) {
      report(cause);
      return false;
    } finally {
      if (valid()) pending.value = "";
    }
  }
  async function saveBackground() {
    return update({ fixedBackground: background.value }, "固定背景已保存");
  }
  async function setEnabled(enabled: boolean) {
    return update({ enabled }, enabled ? "对话记忆已启用" : "对话记忆已停用");
  }
  async function setAutomatic(autoEnabled: boolean) {
    return update(
      { autoEnabled },
      autoEnabled
        ? "自动整理已开启，将按输入预算触发并占用模型额度。"
        : "自动整理已关闭",
    );
  }
  function editSummary() {
    if (!memory.value || pending.value) return;
    summaryDraft.value = copySummary(memory.value.summary);
    editing.value = true;
    estimate.value = undefined;
    notice.value = "";
  }
  function cancelEdit() {
    editing.value = false;
    summaryDraft.value = copySummary(memory.value?.summary || null);
  }
  async function saveSummary() {
    const saved = await update(
      { summary: copySummary(summaryDraft.value) },
      "摘要已保存",
    );
    if (saved) cancelEdit();
    return saved;
  }
  async function getEstimate() {
    if (
      !memory.value ||
      pending.value ||
      loading.value ||
      backgroundDirty.value ||
      editing.value ||
      conflict.value ||
      !valid()
    )
      return;
    pending.value = "estimate";
    error.value = notice.value = "";
    estimate.value = undefined;
    try {
      const value = await request<MemoryEstimate>(path + "/estimate", "POST", {
        version: memory.value.version,
      });
      if (valid()) estimate.value = value;
    } catch (cause) {
      report(cause);
    } finally {
      if (valid()) pending.value = "";
    }
  }
  async function build() {
    const plan = estimate.value;
    if (
      !plan ||
      !memory.value ||
      pending.value ||
      conflict.value ||
      backgroundDirty.value ||
      editing.value ||
      !valid()
    )
      return;
    if (Date.parse(plan.expiresAt) <= Date.now()) {
      estimate.value = undefined;
      error.value = "预估已过期，请重新预估。";
      return;
    }
    if (
      buildAttempt?.estimateId !== plan.id ||
      buildAttempt.version !== plan.version
    )
      buildAttempt = {
        key: crypto.randomUUID(),
        estimateId: plan.id,
        version: plan.version,
      };
    pending.value = "build";
    error.value = notice.value = "";
    try {
      const value = await request<AiRun>(path + "/build", "POST", buildAttempt);
      if (!valid()) return;
      options.observeRun(value);
      estimate.value = undefined;
      buildAttempt = undefined;
    } catch (cause) {
      report(cause);
    } finally {
      if (valid()) pending.value = "";
    }
  }
  async function remove() {
    if (
      !memory.value ||
      pending.value ||
      loading.value ||
      conflict.value ||
      !valid()
    )
      return false;
    pending.value = "delete";
    error.value = notice.value = "";
    try {
      const value = await request<ConversationMemory>(path, "DELETE", {
        version: memory.value.version,
      });
      if (!valid()) return false;
      editing.value = false;
      accept(value, false);
      estimate.value = undefined;
      notice.value = "记忆已删除，原始对话保留。";
      return true;
    } catch (cause) {
      report(cause);
      return false;
    } finally {
      if (valid()) pending.value = "";
    }
  }
  async function cancel(run: AiRun) {
    if (pending.value || !valid()) return;
    pending.value = "cancel";
    error.value = "";
    try {
      const value = await request<AiRun>(
        `/runs/${encodeURIComponent(run.id)}/cancel`,
        "POST",
      );
      if (valid()) options.observeRun(value);
    } catch (cause) {
      report(cause);
    } finally {
      if (valid()) pending.value = "";
    }
  }
  onScopeDispose(() => {
    disposed = true;
    readVersion++;
    for (const controller of controllers) controller.abort();
  });
  return {
    memory,
    background,
    backgroundDirty,
    summaryDraft,
    editing,
    estimate,
    loading,
    pending,
    error,
    notice,
    conflict,
    load,
    saveBackground,
    setEnabled,
    setAutomatic,
    editSummary,
    cancelEdit,
    saveSummary,
    getEstimate,
    build,
    remove,
    cancel,
  };
}
