<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { RouterLink } from "vue-router";
import AppDialog from "../components/AppDialog.vue";
import AppIcon from "../components/AppIcon.vue";
import AiCapabilityChecks from "../components/AiCapabilityChecks.vue";
import { api } from "../infrastructure/ai-client";
import { useAiStore } from "../stores/ai";
import type {
  AiSettings,
  AiSettingsInput,
  AiSettingsTest,
} from "../domain/ai-settings";

const ai = useAiStore();
const formId = useId();
const form = ref<HTMLFormElement>();
const settings = ref<AiSettings>();
const baseUrl = ref("");
const model = ref("");
const apiKey = ref("");
const keyVisible = ref(false);
const loading = ref(true);
const busy = ref<"save" | "test" | "reset" | "">("");
const error = ref("");
const notice = ref("");
const restoreOpen = ref(false);
const settingsVersion = ref(0),
  models = ref<string[]>([]),
  modelLoading = ref(false),
  modelError = ref("");
const draftChanged = computed(
  () =>
    !!settings.value &&
    (baseUrl.value !== settings.value.baseUrl ||
      model.value !== settings.value.model ||
      !!apiKey.value),
);
const sourceLabel = computed(() =>
  settings.value?.source === "personal"
    ? "个人配置"
    : settings.value?.source === "site"
      ? "站点默认"
      : "尚未配置",
);
let initializing = true;
let disposed = false;
let generation = 0;
let controller: AbortController | undefined;
let modelController: AbortController | undefined,
  modelRequest = 0;

function clearKey() {
  apiKey.value = "";
  keyVisible.value = false;
  const input = form.value?.elements.namedItem("apiKey");
  if (input instanceof HTMLInputElement) input.value = "";
}
function apply(value: AiSettings) {
  settingsVersion.value++;
  settings.value = value;
  baseUrl.value = value.baseUrl;
  model.value = value.model;
}
async function discoverModels() {
  if (modelLoading.value || busy.value || !ai.user || !settings.value) return;
  const owner = ai.user.id,
    requestVersion = generation;
  modelController?.abort();
  const modelVersion = ++modelRequest;
  const data = new FormData(form.value);
  const value = {
    baseUrl: String(data.get("baseUrl") || "").trim(),
    model: String(data.get("model") || "").trim(),
    apiKey: String(data.get("apiKey") || "").trim(),
  };
  modelLoading.value = true;
  modelError.value = "";
  modelController = new AbortController();
  try {
    const draft =
      value.baseUrl !== settings.value.baseUrl ||
      value.model !== settings.value.model ||
      !!value.apiKey;
    const result = await api<{ items: string[] }>("/ai-settings/models", {
      method: draft ? "POST" : "GET",
      body: draft ? value : undefined,
      signal: AbortSignal.any([
        modelController.signal,
        AbortSignal.timeout(18000),
      ]),
    });
    if (current(requestVersion, owner) && modelVersion === modelRequest)
      models.value = result.items;
  } catch (cause) {
    if (current(requestVersion, owner) && modelVersion === modelRequest)
      modelError.value = (cause as Error).message;
  } finally {
    if (current(requestVersion, owner) && modelVersion === modelRequest)
      modelLoading.value = false;
  }
}
watch([baseUrl, apiKey], () => {
  modelRequest++;
  modelController?.abort();
  modelLoading.value = false;
  models.value = [];
  modelError.value = "";
});
function current(version: number, owner: string) {
  return !disposed && generation === version && ai.user?.id === owner;
}
async function load() {
  const owner = ai.user?.id;
  if (!owner) return;
  controller?.abort();
  controller = new AbortController();
  const version = ++generation;
  loading.value = true;
  error.value = "";
  try {
    const value = await api<AiSettings>("/ai-settings", {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    });
    if (current(version, owner)) apply(value);
  } catch (cause) {
    if (current(version, owner))
      error.value =
        cause instanceof Error ? cause.message : "设置读取失败，请重试。";
  } finally {
    if (current(version, owner)) loading.value = false;
  }
}
function readForm(): AiSettingsInput | undefined {
  if (!form.value?.reportValidity()) return;
  const data = new FormData(form.value);
  const value = {
    baseUrl: String(data.get("baseUrl") || "").trim(),
    model: String(data.get("model") || "").trim(),
    apiKey: String(data.get("apiKey") || "").trim(),
  };
  baseUrl.value = value.baseUrl;
  model.value = value.model;
  apiKey.value = value.apiKey;
  return value;
}
function savedConfigurationReady() {
  if (!form.value || !settings.value) return false;
  const values = new FormData(form.value);
  baseUrl.value = String(values.get("baseUrl") || "").trim();
  model.value = String(values.get("model") || "").trim();
  apiKey.value = String(values.get("apiKey") || "").trim();
  if (draftChanged.value) {
    notice.value = "先保存当前修改，再验证所保存的配置。";
    return false;
  }
  return true;
}
function toggleKey() {
  // Preserve native password-manager values even when no input event was emitted.
  if (form.value) {
    const data = new FormData(form.value);
    baseUrl.value = String(data.get("baseUrl") || "");
    model.value = String(data.get("model") || "");
    apiKey.value = String(data.get("apiKey") || "");
  }
  keyVisible.value = !keyVisible.value;
}
async function submit(action: "save" | "test") {
  if (busy.value || !settings.value?.configurationAvailable || !ai.user) return;
  const value = readForm();
  if (!value) return;
  const owner = ai.user.id;
  const version = ++generation;
  controller?.abort();
  controller = new AbortController();
  busy.value = action;
  error.value = "";
  notice.value = "";
  try {
    if (action === "test") {
      const result = await api<AiSettingsTest>("/ai-settings/test", {
        method: "POST",
        body: value,
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(30000),
        ]),
      });
      if (current(version, owner))
        notice.value = `连接成功，模型 ${result.model}，耗时 ${Math.round(result.latencyMs)} 毫秒。本次测试未保存设置。`;
    } else {
      const result = await api<AiSettings>("/ai-settings", {
        method: "PUT",
        body: value,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      if (!current(version, owner)) return;
      apply(result);
      clearKey();
      await ai.init();
      if (current(version, owner))
        notice.value = "设置已保存，后续 AI 请求将使用当前账号的配置。";
    }
  } catch (cause) {
    if (current(version, owner))
      error.value =
        cause instanceof Error ? cause.message : "操作未完成，请重试。";
  } finally {
    if (current(version, owner)) busy.value = "";
  }
}
async function restore() {
  if (busy.value || !ai.user) return;
  const owner = ai.user.id;
  const version = ++generation;
  controller?.abort();
  controller = new AbortController();
  busy.value = "reset";
  error.value = "";
  notice.value = "";
  try {
    const value = await api<AiSettings>("/ai-settings", {
      method: "DELETE",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    });
    if (!current(version, owner)) return;
    apply(value);
    clearKey();
    await ai.init();
    if (current(version, owner)) {
      restoreOpen.value = false;
      notice.value = "已恢复站点默认配置。";
    }
  } catch (cause) {
    if (current(version, owner)) {
      restoreOpen.value = false;
      error.value =
        cause instanceof Error ? cause.message : "恢复未完成，请重试。";
    }
  } finally {
    if (current(version, owner)) busy.value = "";
  }
}
watch(
  () => ai.user?.id,
  (owner) => {
    if (initializing) return;
    generation++;
    controller?.abort();
    clearKey();
    settings.value = undefined;
    baseUrl.value = "";
    model.value = "";
    busy.value = "";
    notice.value = "";
    error.value = "";
    restoreOpen.value = false;
    models.value = [];
    modelError.value = "";
    modelLoading.value = false;
    if (owner) void load();
  },
);
onMounted(async () => {
  window.addEventListener("pagehide", clearKey);
  await ai.init();
  if (disposed) return;
  initializing = false;
  loading.value = false;
  if (ai.user) await load();
});
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  controller?.abort();
  clearKey();
  window.removeEventListener("pagehide", clearKey);
  modelRequest++;
  modelController?.abort();
});
</script>

<template>
  <div class="settings-page">
    <header class="page-heading">
      <h1>AI 设置</h1>
      <p class="muted">
        为当前账号选择模型服务。未设置个人配置时，沿用站点默认配置。
      </p>
    </header>
    <div
      v-if="loading || (ai.checking && !settings)"
      class="settings-loading panel"
      role="status"
    >
      正在读取设置…
    </div>
    <section v-else-if="!ai.user" class="settings-login panel">
      <AppIcon name="settings" :size="30" />
      <h2>登录后配置自己的 AI</h2>
      <p>每个账号都可以设置独立的接口地址、模型和 API Key。</p>
      <RouterLink to="/ai" class="button button-primary">去登录</RouterLink>
    </section>
    <template v-else>
      <p v-if="error" class="settings-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="settings-notice" role="status">{{ notice }}</p>
      <section v-if="settings" class="settings-card panel">
        <div class="settings-status">
          <div>
            <h2>模型服务</h2>
            <p>
              当前使用：<strong>{{ sourceLabel }}</strong>
            </p>
          </div>
          <span class="tag">{{ ai.user.username }}</span>
        </div>
        <p
          v-if="settings.message"
          class="settings-service-message"
          role="status"
        >
          {{ settings.message }}
        </p>
        <form ref="form" :id="formId" @submit.prevent="submit('save')">
          <fieldset :disabled="!!busy || !settings.configurationAvailable">
            <div class="settings-field">
              <label :for="`${formId}-base-url`">接口地址</label>
              <input
                :id="`${formId}-base-url`"
                v-model="baseUrl"
                name="baseUrl"
                type="url"
                inputmode="url"
                required
                autocomplete="off"
                autocapitalize="none"
                autocorrect="off"
                :spellcheck="false"
                :aria-describedby="`${formId}-base-help`"
                placeholder="https://api.deepseek.com/v1"
              />
              <small :id="`${formId}-base-help`"
                >填写兼容 Chat Completions 的 API 基础地址，例如
                https://api.deepseek.com/v1。{{
                  settings.allowPrivateUrls
                    ? "当前部署也允许服务器本机或内网地址。"
                    : "默认使用 HTTPS 公网地址。"
                }}</small
              >
            </div>
            <label :for="`${formId}-model`"
              >模型名称
              <input
                :id="`${formId}-model`"
                v-model="model"
                name="model"
                required
                maxlength="160"
                autocomplete="off"
                autocapitalize="none"
                autocorrect="off"
                :spellcheck="false"
                placeholder="填写服务商提供的模型名称"
                :list="formId + '-models'"
              />
              <datalist :id="formId + '-models'">
                <option v-for="item in models" :key="item" :value="item" />
              </datalist>
            </label>
            <div v-if="settings.discoveryAvailable" class="settings-field">
              <button
                type="button"
                class="button"
                :disabled="modelLoading"
                @click="discoverModels"
              >
                {{ modelLoading ? "正在读取模型…" : "读取模型列表" }}
              </button>
              <small v-if="models.length"
                >已读取{{
                  models.length
                }}个模型，可在模型名称的建议中选择，也可手动填写。</small
              >
              <small v-if="modelError" role="status">{{ modelError }}</small>
            </div>
            <div class="settings-key-field">
              <label :for="`${formId}-key`">API Key</label>
              <div class="settings-key-input">
                <input
                  :id="`${formId}-key`"
                  v-model="apiKey"
                  name="apiKey"
                  :type="keyVisible ? 'text' : 'password'"
                  :required="!settings.hasKey"
                  autocomplete="off"
                  autocapitalize="none"
                  autocorrect="off"
                  :spellcheck="false"
                  :placeholder="
                    settings.hasKey
                      ? '留空以保留已保存密钥'
                      : '填写自己的 API Key'
                  "
                />
                <button
                  type="button"
                  :aria-label="keyVisible ? '隐藏 API Key' : '显示 API Key'"
                  :aria-pressed="keyVisible"
                  @click="toggleKey"
                >
                  {{ keyVisible ? "隐藏" : "显示" }}
                </button>
              </div>
              <small v-if="settings.hasKey"
                >已保存个人密钥{{
                  settings.keyHint ? `（${settings.keyHint}）` : ""
                }}；留空时保留。完整密钥不会回显。</small
              >
              <small v-else
                >仅用于当前账号的 AI 请求。保存后不在页面回显完整密钥。</small
              >
            </div>
            <div class="settings-actions">
              <button
                v-if="!settings.capabilityChecksAvailable"
                type="button"
                class="button"
                @click="submit('test')"
              >
                {{ busy === "test" ? "正在测试…" : "测试连接" }}
              </button>
              <button type="submit" class="button button-primary">
                {{ busy === "save" ? "正在保存…" : "保存设置" }}
              </button>
            </div>
          </fieldset>
        </form>
        <div class="settings-default">
          <div>
            <h3>站点默认</h3>
            <p>
              {{
                settings.defaultConfigured
                  ? `模型：${settings.defaultModel}`
                  : "站点尚未配置默认模型服务。"
              }}
            </p>
            <p>恢复后删除当前账号的个人配置，已有对话和学习记录保留。</p>
          </div>
          <button
            class="button button-quiet"
            :disabled="!settings.configured || !!busy"
            @click="restoreOpen = true"
          >
            恢复站点默认
          </button>
        </div>
        <AiCapabilityChecks
          v-if="settings.capabilityChecksAvailable"
          :key="ai.user.id + ':' + settingsVersion"
          :owner-id="ai.user.id"
          :draft-changed="draftChanged"
          :enabled="settings.enabled"
          :can-verify="savedConfigurationReady"
        />
      </section>
      <button v-else class="button" @click="load">重新读取设置</button>
    </template>
    <AppDialog v-model:open="restoreOpen" label="恢复站点默认">
      <section class="settings-confirm panel">
        <h2>恢复站点默认</h2>
        <p>
          将删除当前账号保存的接口地址、模型和密钥，后续请求沿用站点默认配置。已有对话、题目和学习记录保留。
        </p>
        <div class="settings-confirm-actions">
          <button
            class="button"
            :disabled="!!busy"
            @click="restoreOpen = false"
          >
            取消
          </button>
          <button
            class="button button-primary"
            :disabled="!!busy"
            @click="restore"
          >
            {{ busy === "reset" ? "正在恢复…" : "确认恢复" }}
          </button>
        </div>
      </section>
    </AppDialog>
  </div>
</template>

<style scoped>
.settings-page {
  max-width: 900px;
  margin: 0 auto;
}
.settings-page > .page-heading {
  display: block;
}
.settings-page > .page-heading p {
  margin-top: 10px;
  line-height: 1.8;
  max-width: 680px;
}
.settings-card {
  padding: 28px;
}
.settings-status {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 22px;
  border-bottom: 1px solid var(--border);
}
.settings-status h2 {
  font-size: 1.2rem;
}
.settings-status p {
  margin-top: 8px;
  color: var(--muted);
  font-size: 0.875rem;
}
.settings-status strong {
  color: var(--text);
  font-weight: 500;
}
.settings-status .tag {
  flex-shrink: 0;
  max-width: 45%;
  overflow-wrap: anywhere;
  white-space: normal;
}
.settings-card form {
  margin-top: 24px;
}
.settings-card fieldset {
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
  display: grid;
  gap: 22px;
}
.settings-card label {
  display: grid;
  gap: 9px;
  font-weight: 500;
}
.settings-card input {
  display: block;
  width: 100%;
  min-width: 0;
  min-height: 46px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  color: var(--text);
  font-size: 1rem;
  line-height: 1.5;
  -webkit-text-fill-color: var(--text);
}
.settings-card input:disabled {
  background: #f4f6f3;
  opacity: 1;
}
.settings-card small {
  display: block;
  font-size: 0.8125rem;
  line-height: 1.7;
  font-weight: 400;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.settings-field,
.settings-key-field {
  display: grid;
  gap: 9px;
}
.settings-key-input {
  display: flex;
  align-items: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: white;
}
.settings-key-input:focus-within {
  outline: 2px solid #aec6aa;
  outline-offset: 2px;
}
.settings-key-input input {
  border: 0;
  background: transparent;
}
.settings-key-input input:focus {
  outline: 0;
}
.settings-key-input button {
  min-width: 64px;
  min-height: 44px;
  border: 0;
  background: transparent;
  color: var(--primary);
  font-size: 0.875rem;
  flex-shrink: 0;
}
.settings-actions {
  display: flex;
  gap: 12px;
  padding-top: 2px;
}
.settings-actions .button {
  min-height: 44px;
}
.settings-default {
  display: flex;
  gap: 22px;
  align-items: flex-start;
  justify-content: space-between;
  border-top: 1px solid var(--border);
  padding-top: 22px;
  margin-top: 26px;
}
.settings-default h3 {
  font-size: 0.9375rem;
}
.settings-default p {
  margin-top: 8px;
  color: var(--muted);
  font-size: 0.8125rem;
  line-height: 1.7;
}
.settings-default .button {
  flex-shrink: 0;
}
.settings-error,
.settings-notice,
.settings-service-message {
  padding: 13px 16px;
  margin-bottom: 18px;
  border-radius: 9px;
  font-size: 0.875rem;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.settings-error {
  background: #fff0eb;
  color: #9a4434;
}
.settings-notice {
  background: #eaf3e7;
  color: #315c3a;
}
.settings-service-message {
  margin-top: 20px;
  margin-bottom: 0;
  background: #f5f2e6;
  color: #71643b;
}
.settings-loading {
  padding: 30px;
  color: var(--muted);
}
.settings-login {
  padding: 36px;
  text-align: center;
}
.settings-login > .app-icon {
  color: var(--primary);
}
.settings-login h2 {
  margin-top: 18px;
  font-size: 1.2rem;
}
.settings-login p {
  color: var(--muted);
  line-height: 1.8;
  margin: 12px 0 22px;
}
.settings-confirm {
  width: min(470px, calc(100% - 32px));
  padding: 26px;
  margin: auto;
  align-self: center;
  pointer-events: auto;
}
.settings-confirm h2 {
  font-size: 1.2rem;
}
.settings-confirm p {
  margin-top: 15px;
  line-height: 1.8;
  color: var(--muted);
}
.settings-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 24px;
}
@media (max-width: 700px) {
  .settings-card {
    padding: 21px 18px;
  }
  .settings-status {
    padding-bottom: 19px;
  }
  .settings-status .tag {
    max-width: 40%;
    font-size: 0.75rem;
  }
  .settings-default {
    display: block;
  }
  .settings-default > .button {
    margin-top: 16px;
  }
  .settings-actions .button {
    flex: 1;
    padding-left: 10px;
    padding-right: 10px;
  }
  .settings-login {
    padding: 30px 22px;
  }
}
</style>
