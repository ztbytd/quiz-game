<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import AppDialog from "./AppDialog.vue";
import { api, ApiError } from "../infrastructure/ai-client";
import { useAiStore } from "../stores/ai";
import {
  capabilityKinds,
  type CapabilityKind,
  type ModelCapabilities,
} from "../../packages/contracts/model-capabilities";
import type { AiRun } from "../../packages/contracts/ai";
const props = defineProps<{
  ownerId: string;
  draftChanged: boolean;
  enabled: boolean;
  canVerify: () => boolean;
}>();
const ai = useAiStore(),
  data = ref<ModelCapabilities>(),
  error = ref(""),
  pending = ref(""),
  loading = ref(false);
const confirmUnknown = ref<CapabilityKind>();
const labels = { chat: "聊天", stream: "连续流式", structured: "结构化出题" };
const active = computed(() =>
  data.value?.checks.some(
    (check) => check.run && ["queued", "running"].includes(check.run.status),
  ),
);
let disposed = false,
  version = 0,
  timer: ReturnType<typeof setTimeout> | undefined;
const controllers = new Set<AbortController>();
const attempts = new Map<
  CapabilityKind,
  { key: string; fingerprint: string }
>();
const valid = () => !disposed && ai.user?.id === props.ownerId;
async function request<T>(url: string, method = "GET", body?: unknown) {
  const controller = new AbortController();
  controllers.add(controller);
  try {
    return await api<T>(url, {
      method,
      body,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    });
  } finally {
    controllers.delete(controller);
  }
}
async function refresh() {
  if (!valid()) return;
  const generation = ++version;
  loading.value = true;
  if (timer) clearTimeout(timer);
  try {
    const value = await request<ModelCapabilities>("/ai-settings/capabilities");
    if (valid() && generation === version) data.value = value;
  } catch (cause) {
    if (valid() && generation === version)
      error.value = (cause as Error).message;
  } finally {
    if (valid() && generation === version) {
      loading.value = false;
      if (active.value) timer = setTimeout(() => void refresh(), 1500);
    }
  }
}
function choose(kind: CapabilityKind) {
  if (!props.canVerify()) return;
  const previous = data.value?.checks.find((check) => check.kind === kind)?.run;
  if (previous?.status === "outcome_unknown") confirmUnknown.value = kind;
  else void verify(kind);
}
async function verify(kind: CapabilityKind, acknowledgeUnknown = false) {
  if (
    !data.value ||
    pending.value ||
    props.draftChanged ||
    !props.enabled ||
    !props.canVerify() ||
    !valid()
  )
    return;
  const fingerprint = data.value.fingerprint;
  let attempt = attempts.get(kind);
  if (!attempt || attempt.fingerprint !== fingerprint) {
    attempt = { key: crypto.randomUUID(), fingerprint };
    attempts.set(kind, attempt);
  }
  pending.value = kind;
  error.value = "";
  confirmUnknown.value = undefined;
  try {
    await request<AiRun>("/ai-settings/capabilities/" + kind, "POST", {
      ...attempt,
      acknowledgeUnknown,
    });
    if (!valid()) return;
    attempts.delete(kind);
    await refresh();
  } catch (cause) {
    if (valid()) {
      error.value = (cause as Error).message;
      if (cause instanceof ApiError && cause.status !== 0)
        attempts.delete(kind);
    }
  } finally {
    if (valid()) pending.value = "";
  }
}
async function cancel(run: AiRun) {
  if (pending.value || !valid()) return;
  pending.value = "cancel";
  error.value = "";
  try {
    await request("/runs/" + encodeURIComponent(run.id) + "/cancel", "POST");
    if (valid()) await refresh();
  } catch (cause) {
    if (valid()) error.value = (cause as Error).message;
  } finally {
    if (valid()) pending.value = "";
  }
}
onMounted(() => void refresh());
onBeforeUnmount(() => {
  disposed = true;
  version++;
  if (timer) clearTimeout(timer);
  for (const c of controllers) c.abort();
});
</script>
<template>
  <section class="capability-checks" aria-label="模型能力验证">
    <h3>模型能力验证</h3>
    <p class="muted">
      分别主动验证聊天、连续流式和实际出题结构。每项最多一次模型请求，占用账号额度；短回复成功不能代表出题可用。结果记录本次验证时间，配置或密钥变化后失效。
    </p>
    <p v-if="draftChanged" role="status" class="muted">
      先保存当前修改，再验证所保存的配置。
    </p>
    <p v-if="error" role="alert" class="capability-error">{{ error }}</p>
    <p v-if="loading && !data" role="status">正在读取验证记录…</p>
    <div v-if="data" class="capability-list">
      <article
        v-for="kind in capabilityKinds"
        :key="kind"
        :data-capability="kind"
      >
        <div class="capability-heading">
          <h4>{{ labels[kind] }}</h4>
          <span>{{
            data.checks.find((c) => c.kind === kind)?.result.status ===
            "verified"
              ? "已验证"
              : data.checks.find((c) => c.kind === kind)?.result.status ===
                  "failed"
                ? "失败"
                : "未验证"
          }}</span>
        </div>
        <template
          v-for="check in data.checks.filter((c) => c.kind === kind)"
          :key="check.kind"
        >
          <p>{{ check.result.detail }}</p>
          <time
            v-if="check.result.checkedAt"
            :datetime="check.result.checkedAt"
            >{{ new Date(check.result.checkedAt).toLocaleString() }}</time
          >
          <p class="muted">
            本次预留上限：{{ kind === "structured" ? "12,000" : "4,000" }}
            用量单位，执行后按返回用量计量。
          </p>
          <div class="capability-actions">
            <button
              v-if="
                check.run && ['queued', 'running'].includes(check.run.status)
              "
              class="button"
              :disabled="!!pending"
              @click="cancel(check.run)"
            >
              取消{{ labels[kind] }}验证
            </button>
            <button
              v-else
              class="button"
              :disabled="
                !!pending || draftChanged || !enabled || !data.configured
              "
              @click="choose(kind)"
            >
              {{
                pending === kind
                  ? "正在提交…"
                  : check.result.checkedAt
                    ? "重新验证" + labels[kind]
                    : "验证" + labels[kind]
              }}
            </button>
          </div>
        </template>
      </article>
    </div>
    <button
      class="button button-quiet"
      :disabled="loading || !!pending"
      @click="
        error = '';
        refresh();
      "
    >
      刷新验证记录
    </button>
    <AppDialog
      :open="!!confirmUnknown"
      label="再次验证模型能力"
      @update:open="!$event && (confirmUnknown = undefined)"
    >
      <section class="capability-confirm panel">
        <h3>再次验证模型能力</h3>
        <p>
          上次验证的结果和用量待核实，用量仍按原预算保守计入。再次验证会创建新的付费请求。
        </p>
        <div class="capability-actions">
          <button class="button" @click="confirmUnknown = undefined">
            取消</button
          ><button
            class="button button-primary"
            @click="confirmUnknown && verify(confirmUnknown, true)"
          >
            确认再次验证
          </button>
        </div>
      </section>
    </AppDialog>
  </section>
</template>
<style scoped>
.capability-checks {
  border-top: 1px solid var(--border);
  padding-top: 24px;
  margin-top: 24px;
}
.capability-checks > p {
  line-height: 1.7;
  font-size: 0.875rem;
  margin: 12px 0;
}
.capability-list {
  display: grid;
  gap: 12px;
  margin: 18px 0;
}
.capability-list article {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 18px;
  min-width: 0;
}
.capability-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.capability-heading h4 {
  margin: 0;
}
.capability-heading span {
  font-size: 0.8125rem;
}
.capability-list p,
.capability-list time {
  font-size: 0.8125rem;
  line-height: 1.7;
  overflow-wrap: anywhere;
  margin-top: 10px;
}
.capability-list time {
  display: block;
  color: var(--muted);
}
.capability-actions {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
  flex-wrap: wrap;
  margin-top: 14px;
}
.capability-actions .button {
  min-height: 44px;
}
.capability-error {
  color: #a43d36;
}
.capability-confirm {
  margin: auto;
  width: min(440px, calc(100vw - 32px));
  padding: 24px;
}
.capability-confirm p {
  line-height: 1.7;
  margin: 16px 0;
}
</style>
