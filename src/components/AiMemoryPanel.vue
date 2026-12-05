<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import AppDialog from "./AppDialog.vue";
import AppIcon from "./AppIcon.vue";
import { useAiStore } from "../stores/ai";
import { useConversationMemory } from "../composables/useConversationMemory";
import {
  memorySections,
  type MemorySection,
} from "../../packages/contracts/memory";

const props = defineProps<{
  open: boolean;
  ownerId: string;
  conversationId: string;
}>();
const emit = defineEmits<{
  "update:open": [value: boolean];
  source: [messageId: string];
}>();
const ai = useAiStore();
const backgroundId = useId();
const state = useConversationMemory({
  conversationId: props.conversationId,
  // The owner/conversation key disposes this scope when navigation changes.
  // Same-conversation source navigation temporarily clears ai.current.
  isCurrent: () => ai.user?.id === props.ownerId,
  observeRun: ai.watchMemoryRun,
});
const {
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
} = state;
const deleting = ref(false);
const labels: Record<MemorySection, string> = {
  goals: "目标",
  facts: "用户确认事实",
  constraints: "约束",
  decisions: "已确认结论",
  corrections: "用户纠正",
  openQuestions: "待解决问题",
  assumptions: "模型推测",
};
const run = computed(() =>
  ai.memoryRun?.conversation_id === props.conversationId
    ? ai.memoryRun
    : undefined,
);
const working = computed(() => !!pending.value || loading.value);
const progress = computed(() => {
  const value = run.value?.output?.memoryProgress;
  return Number.isSafeInteger(value?.completedCalls) &&
    Number.isSafeInteger(value?.totalCalls) &&
    value.totalCalls > 0 &&
    value.completedCalls >= 0 &&
    value.completedCalls <= value.totalCalls
    ? `${value.completedCalls}/${value.totalCalls} 个整理步骤已完成`
    : "";
});
const runStatus = computed(() => {
  switch (run.value?.status) {
    case "queued":
      return "正在等待整理";
    case "running":
      return "正在整理对话记忆";
    case "succeeded":
      return "整理已完成";
    case "partially_succeeded":
      return "部分整理已完成";
    case "outcome_unknown":
      return "整理结果待确认，请先刷新查看。";
    case "canceled":
      return "整理已取消，原有记忆保留。";
    case "failed":
      return run.value.error || "整理未完成，原有记忆保留。";
    default:
      return "";
  }
});
let handledTerminal = "";
watch(
  () => props.open,
  (open) => {
    if (open && !memory.value && !loading.value) void state.load();
  },
  { immediate: true },
);
watch(
  () => [run.value?.id, run.value?.status, pending.value] as const,
  ([id, status, action]) => {
    if (!id || !status || ["queued", "running"].includes(status) || action)
      return;
    const key = id + ":" + status;
    if (handledTerminal === key) return;
    handledTerminal = key;
    // Reading the result never starts or repeats a model call.
    void state.load();
  },
);
function source(messageId: string) {
  emit("update:open", false);
  emit("source", messageId);
}
async function remove() {
  if (await state.remove()) deleting.value = false;
}
async function updateEnabled(event: Event) {
  const input = event.target as HTMLInputElement;
  await state.setEnabled(input.checked);
  input.checked = memory.value?.enabled ?? false;
}
async function updateAutomatic(event: Event) {
  const input = event.target as HTMLInputElement;
  await state.setAutomatic(input.checked);
  input.checked = memory.value?.autoEnabled ?? false;
}
</script>

<template>
  <AppDialog
    :open="open"
    label="对话记忆"
    @update:open="emit('update:open', $event)"
  >
    <aside class="ai-memory-panel">
      <header class="memory-header">
        <h2>对话记忆</h2>
        <button
          class="icon-button"
          aria-label="关闭对话记忆"
          @click="emit('update:open', false)"
        >
          <AppIcon name="close" />
        </button>
      </header>
      <div class="memory-content">
        <p v-if="loading && !memory" role="status" class="memory-muted">
          正在读取记忆…
        </p>
        <div v-if="error" class="memory-error" role="alert">
          <p>{{ error }}</p>
          <button
            class="button button-small"
            :disabled="working"
            @click="state.load"
          >
            刷新记忆
          </button>
        </div>
        <p v-if="notice" class="memory-notice" role="status">{{ notice }}</p>
        <template v-if="memory">
          <div class="memory-state-row">
            <label class="memory-toggle">
              <input
                type="checkbox"
                :checked="memory.enabled"
                :disabled="working || conflict"
                @change="updateEnabled"
              />
              启用对话记忆
            </label>
            <button
              class="memory-text-button"
              :disabled="working"
              @click="state.load"
            >
              刷新记忆
            </button>
          </div>
          <section
            v-if="memory.autoEnabled !== undefined"
            class="memory-section"
          >
            <label class="memory-toggle"
              ><input
                type="checkbox"
                :checked="memory.autoEnabled"
                :disabled="working || conflict || !memory.enabled"
                @change="updateAutomatic"
              />自动整理记忆</label
            >
            <p class="memory-muted">
              默认关闭。开启后，在回复完成且实际输入达到预算的80%，或较早消息未能纳入时，自动整理历史。每次最多2次额外模型调用，占用当前账号额度；同一历史范围不自动重试，结果未知时暂停。
            </p>
            <p v-if="memory.automaticNotice" class="memory-muted" role="status">
              {{ memory.automaticNotice }}
            </p>
          </section>
          <section class="memory-section">
            <h3><label :for="backgroundId">固定背景</label></h3>
            <p class="memory-muted">
              填写项目背景、目标、技术栈和约束，保存后用于后续回复。
            </p>
            <textarea
              :id="backgroundId"
              v-model="background"
              aria-label="固定背景"
              rows="6"
              maxlength="8000"
              :disabled="working"
              placeholder="例如：项目使用 Vue 3 和 TypeScript，面向移动端，暂不引入新依赖。"
            ></textarea>
            <div class="memory-actions">
              <span class="memory-muted">保存不调用模型</span>
              <button
                class="button button-small button-primary"
                :disabled="working || conflict || !backgroundDirty"
                @click="state.saveBackground"
              >
                保存背景
              </button>
            </div>
          </section>

          <section class="memory-section">
            <div class="memory-section-heading">
              <h3>历史摘要</h3>
              <button
                v-if="memory.summary && !editing"
                class="memory-text-button"
                :disabled="working"
                @click="state.editSummary"
              >
                编辑摘要
              </button>
            </div>
            <p class="memory-muted">
              {{
                memory.coveredThrough
                  ? typeof memory.coveredMessageCount === "number"
                    ? `已整理 ${memory.coveredMessageCount} 条历史消息`
                    : "历史前缀已整理，可查看各条来源"
                  : "尚未整理历史消息"
              }}<span v-if="memory.summaryOrigin === 'user'">
                · 已由你编辑</span
              >
            </p>
            <button
              v-if="memory.coveredThroughMessageId"
              class="memory-text-button"
              @click="source(memory.coveredThroughMessageId)"
            >
              查看覆盖末条消息
            </button>
            <p v-if="!memory.enabled" class="memory-muted">
              记忆已停用，后续回复暂不使用固定背景和摘要。
            </p>

            <div v-if="editing" class="memory-summary-edit">
              <section
                v-for="section in memorySections"
                :key="section"
                class="memory-summary-section"
              >
                <h4>{{ labels[section] }}</h4>
                <div
                  v-for="(item, index) in summaryDraft[section]"
                  :key="section + index"
                  class="memory-edit-item"
                >
                  <textarea
                    v-model="item.text"
                    :aria-label="labels[section] + '第' + (index + 1) + '项'"
                    rows="3"
                    maxlength="300"
                    :disabled="working"
                  ></textarea>
                  <div class="memory-item-actions">
                    <span class="memory-muted"
                      >{{ item.sources.length }} 条来源</span
                    >
                    <button
                      class="memory-text-button"
                      :aria-label="
                        '删除' + labels[section] + '第' + (index + 1) + '项'
                      "
                      :disabled="working"
                      @click="summaryDraft[section].splice(index, 1)"
                    >
                      删除此项
                    </button>
                  </div>
                </div>
                <p v-if="!summaryDraft[section].length" class="memory-muted">
                  暂无
                </p>
              </section>
              <div class="memory-actions memory-actions-end">
                <button
                  class="button button-small"
                  :disabled="working"
                  @click="state.cancelEdit"
                >
                  取消编辑
                </button>
                <button
                  class="button button-small button-primary"
                  :disabled="working || conflict"
                  @click="state.saveSummary"
                >
                  保存摘要
                </button>
              </div>
            </div>
            <div v-else-if="memory.summary" class="memory-summary">
              <section
                v-for="section in memorySections.filter(
                  (key) => memory?.summary?.[key]?.length,
                )"
                :key="section"
                class="memory-summary-section"
                :data-memory-section="section"
              >
                <h4>{{ labels[section] }}</h4>
                <div
                  v-for="(item, index) in memory.summary[section]"
                  :key="index"
                  class="memory-summary-item"
                >
                  <p>{{ item.text }}</p>
                  <button
                    v-for="(reference, sourceIndex) in item.sources"
                    :key="reference.messageId + sourceIndex"
                    class="memory-source"
                    aria-label="查看来源消息"
                    @click="source(reference.messageId)"
                  >
                    <AppIcon name="document" :size="14" /><span>{{
                      reference.quote || "原始消息"
                    }}</span>
                  </button>
                </div>
              </section>
              <p
                v-if="
                  !memorySections.some((key) => memory?.summary?.[key]?.length)
                "
                class="memory-muted"
              >
                摘要暂无条目
              </p>
            </div>

            <div
              v-if="runStatus"
              class="memory-run"
              role="status"
              :data-memory-status="run?.status"
            >
              <p>{{ runStatus }}</p>
              <p v-if="progress" class="memory-muted">{{ progress }}</p>
              <p v-if="ai.memoryConnectionError" class="memory-muted">
                连接中断，正在查询整理进度。
              </p>
              <button
                v-if="ai.memoryActive"
                class="button button-small"
                :disabled="working"
                @click="run && state.cancel(run)"
              >
                取消整理
              </button>
              <button
                v-else-if="run?.status === 'outcome_unknown'"
                class="button button-small"
                :disabled="working"
                @click="state.load"
              >
                刷新记忆
              </button>
            </div>

            <p v-if="backgroundDirty || editing" class="memory-muted">
              保存或取消当前编辑后，可预估整理范围。
            </p>
            <p v-else-if="ai.active" class="memory-muted">
              当前回复完成后可整理记忆。
            </p>
            <button
              class="button button-small"
              :disabled="
                working ||
                conflict ||
                backgroundDirty ||
                editing ||
                ai.active ||
                ai.memoryActive ||
                !ai.enabled
              "
              @click="state.getEstimate"
            >
              {{ pending === "estimate" ? "正在预估…" : "预估整理" }}
            </button>

            <div v-if="estimate" class="memory-estimate">
              <h4>本次整理预估</h4>
              <dl>
                <div>
                  <dt>整理范围</dt>
                  <dd>本次 {{ estimate.coveredMessageCount }} 条消息</dd>
                </div>
                <div v-if="estimate.remainingMessageCount">
                  <dt>未纳入</dt>
                  <dd>{{ estimate.remainingMessageCount }} 条消息</dd>
                </div>
                <div>
                  <dt>模型调用</dt>
                  <dd>
                    {{ estimate.callCount }} 次，最多 {{ estimate.maxCalls }} 次
                  </dd>
                </div>
                <div>
                  <dt>预留用量（估算）</dt>
                  <dd>
                    {{ estimate.estimatedTokens.toLocaleString() }} tokens
                  </dd>
                </div>
                <div>
                  <dt>输入预算</dt>
                  <dd>{{ (estimate.inputBytes / 1024).toFixed(1) }} KiB</dd>
                </div>
                <div>
                  <dt>模型</dt>
                  <dd>{{ estimate.model }}</dd>
                </div>
              </dl>
              <p
                v-for="warning in estimate.warnings"
                :key="warning"
                class="memory-muted"
              >
                {{ warning }}
              </p>
              <p class="memory-muted">开始整理会产生模型用量。</p>
              <button
                class="button button-small button-primary"
                :disabled="
                  working ||
                  conflict ||
                  backgroundDirty ||
                  editing ||
                  ai.active ||
                  ai.memoryActive ||
                  !estimate.callCount
                "
                @click="state.build"
              >
                开始整理
              </button>
            </div>
          </section>

          <footer class="memory-footer">
            <span class="memory-muted">版本 {{ memory.version }}</span>
            <button
              class="memory-text-button memory-danger"
              :disabled="working || conflict"
              @click="deleting = true"
            >
              删除记忆
            </button>
          </footer>
        </template>
      </div>
    </aside>
  </AppDialog>
  <AppDialog v-model:open="deleting" label="删除对话记忆">
    <section class="memory-delete-dialog">
      <h2>删除对话记忆</h2>
      <p>删除固定背景和历史摘要，原始消息保留。正在整理的旧结果将失效。</p>
      <p v-if="error" class="memory-error" role="alert">{{ error }}</p>
      <div class="memory-actions memory-actions-end">
        <button class="button" :disabled="working" @click="deleting = false">
          取消
        </button>
        <button
          class="button button-primary"
          :disabled="working || conflict"
          @click="remove"
        >
          确认删除记忆
        </button>
      </div>
    </section>
  </AppDialog>
</template>

<style scoped>
.ai-memory-panel {
  width: min(520px, 100vw);
  height: 100%;
  background: var(--surface, #fff);
  display: flex;
  flex-direction: column;
  box-shadow: -8px 0 40px #182d1f12;
}
.memory-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 24px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border, #e1e6df);
}
.memory-header h2,
.memory-delete-dialog h2 {
  margin: 0;
  font-size: 1.125rem;
  font-weight: 600;
}
.memory-content {
  padding: 22px 24px max(24px, env(safe-area-inset-bottom));
  overflow: auto;
  overscroll-behavior: contain;
  min-height: 0;
}
.memory-content .button,
.memory-delete-dialog .button {
  min-height: 44px;
}
.memory-header .icon-button {
  width: 44px;
  height: 44px;
}
.memory-content p {
  margin: 0 0 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.memory-muted {
  font-size: 0.8125rem;
  color: var(--muted, #758177);
}
.memory-state-row,
.memory-actions,
.memory-section-heading,
.memory-footer,
.memory-item-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.memory-state-row {
  margin-bottom: 22px;
}
.memory-toggle {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 0.875rem;
}
.memory-toggle input {
  width: 18px;
  height: 18px;
  accent-color: var(--primary, #23634c);
}
.memory-section {
  margin-bottom: 26px;
}
.memory-section h3 {
  margin: 0 0 10px;
  font-size: 0.9375rem;
  font-weight: 600;
}
.memory-section-heading h3 {
  margin: 0;
}
.memory-section-heading {
  margin-bottom: 8px;
}
.memory-content textarea {
  display: block;
  width: 100%;
  max-width: 100%;
  min-height: 84px;
  padding: 12px;
  border: 1px solid var(--border, #dce3da);
  border-radius: 9px;
  background: var(--background, #fafbf9);
  color: inherit;
  font: inherit;
  font-size: 16px;
  line-height: 1.65;
  resize: vertical;
}
.memory-content textarea:focus {
  outline: 2px solid #23634c44;
  outline-offset: 1px;
}
.memory-actions {
  margin-top: 12px;
}
.memory-actions-end {
  justify-content: flex-end;
}
.memory-text-button {
  padding: 8px 2px;
  min-height: 40px;
  background: transparent;
  border: 0;
  color: var(--primary, #23634c);
  font: inherit;
  font-size: 0.8125rem;
}
.memory-text-button:disabled {
  opacity: 0.45;
  cursor: default;
}
.memory-summary-section {
  margin: 18px 0;
}
.memory-summary-section h4,
.memory-estimate h4 {
  margin: 0 0 9px;
  font-size: 0.8125rem;
  font-weight: 600;
}
.memory-summary-item {
  margin: 0 0 17px;
}
.memory-summary-item > p {
  font-size: 0.875rem;
  margin-bottom: 6px;
}
.memory-source {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  max-width: 100%;
  min-height: 36px;
  padding: 7px 9px;
  margin: 4px 0;
  border: 0;
  border-radius: 6px;
  background: #f0f4ed;
  text-align: left;
  font: inherit;
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--primary, #23634c);
}
.memory-source svg {
  flex-shrink: 0;
  margin-top: 2px;
}
.memory-source span {
  overflow-wrap: anywhere;
  min-width: 0;
}
.memory-edit-item {
  margin: 10px 0 16px;
}
.memory-run,
.memory-estimate {
  padding: 15px;
  border: 1px solid var(--border, #dce3da);
  border-radius: 9px;
  margin: 16px 0;
}
.memory-run p {
  font-size: 0.875rem;
}
.memory-estimate dl {
  margin: 12px 0;
  font-size: 0.8125rem;
}
.memory-estimate dl > div {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  padding: 6px 0;
}
.memory-estimate dt {
  color: var(--muted, #758177);
  flex-shrink: 0;
}
.memory-estimate dd {
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
  min-width: 0;
}
.memory-error {
  font-size: 0.875rem;
  color: #a43d36;
  margin-bottom: 16px;
}
.memory-notice {
  color: var(--primary, #23634c);
  font-size: 0.875rem;
}
.memory-footer {
  padding-top: 14px;
  border-top: 1px solid var(--border, #dce3da);
}
.memory-danger {
  color: #9f4038;
}
.memory-delete-dialog {
  margin: auto;
  width: min(440px, calc(100vw - 32px));
  padding: 24px;
  border-radius: 14px;
  background: var(--surface, #fff);
}
.memory-delete-dialog p {
  font-size: 0.875rem;
  line-height: 1.7;
}
@media (max-width: 600px) {
  .memory-header {
    padding: 12px 18px;
  }
  .memory-content {
    padding: 18px 18px max(24px, env(safe-area-inset-bottom));
  }
}
</style>
