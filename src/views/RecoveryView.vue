<script setup lang="ts">
import { ref } from "vue";
import { api, clearIdentity } from "../infrastructure/ai-client";

const form = ref<HTMLFormElement>(),
  username = ref(""),
  code = ref(""),
  password = ref(""),
  visible = ref(false),
  busy = ref(false),
  error = ref(""),
  done = ref(false);
function captureNativeForm() {
  if (!form.value) return;
  const data = new FormData(form.value);
  username.value = String(data.get("username") || "");
  code.value = String(data.get("code") || "");
  password.value = String(data.get("newPassword") || "");
}
function togglePassword() {
  captureNativeForm();
  visible.value = !visible.value;
}
async function submit() {
  if (busy.value || done.value || !form.value) return;
  captureNativeForm();
  busy.value = true;
  error.value = "";
  try {
    await api("/auth/recover", {
      method: "POST",
      body: {
        username: username.value,
        code: code.value,
        newPassword: password.value,
      },
    });
    clearIdentity();
    done.value = true;
    code.value = password.value = "";
  } catch (cause) {
    error.value =
      cause instanceof Error ? cause.message : "暂时无法重设密码，请稍后再试。";
  } finally {
    busy.value = false;
  }
}
function login() {
  location.hash = "#/ai";
  location.reload();
}
</script>
<template>
  <section class="recovery-page">
    <div class="recovery-card">
      <h1>重设密码</h1>
      <template v-if="done">
        <p role="status">密码已重设，旧登录已退出。</p>
        <button class="button button-primary" @click="login">返回登录</button>
      </template>
      <form v-else ref="form" @submit.prevent="submit">
        <p class="recovery-help">
          请联系部署者核实账号归属并获取一次性恢复码。恢复码默认 15 分钟有效。
        </p>
        <fieldset :disabled="busy">
          <label
            >用户名<input
              v-model="username"
              name="username"
              autocomplete="username"
              autocapitalize="none"
              autocorrect="off"
              :spellcheck="false"
              maxlength="80"
              required
          /></label>
          <label
            >恢复码<input
              v-model="code"
              name="code"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              :spellcheck="false"
              maxlength="160"
              required
          /></label>
          <label for="recovery-password">新密码</label>
          <div class="recovery-password">
            <input
              id="recovery-password"
              v-model="password"
              name="newPassword"
              :type="visible ? 'text' : 'password'"
              autocomplete="new-password"
              autocapitalize="none"
              autocorrect="off"
              :spellcheck="false"
              minlength="12"
              maxlength="200"
              aria-describedby="recovery-password-hint"
              required
            />
            <button
              type="button"
              :aria-label="visible ? '隐藏新密码' : '显示新密码'"
              :aria-pressed="visible"
              @click="togglePassword"
            >
              {{ visible ? "隐藏" : "显示" }}
            </button>
          </div>
          <p id="recovery-password-hint" class="recovery-help">
            至少 12 个字符。重设后需重新登录。
          </p>
          <p v-if="error" class="recovery-error" role="alert">{{ error }}</p>
          <button type="submit" class="button button-primary">
            {{ busy ? "正在重设…" : "重设密码" }}
          </button>
        </fieldset>
        <RouterLink to="/ai">返回登录</RouterLink>
      </form>
    </div>
  </section>
</template>
<style scoped>
.recovery-page {
  display: grid;
  place-items: start center;
  padding: 40px 20px;
}
.recovery-card {
  width: min(100%, 460px);
  padding: 28px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface, #fff);
}
h1 {
  margin: 0 0 20px;
  font-size: 1.3rem;
}
fieldset {
  border: 0;
  padding: 0;
  margin: 0 0 16px;
  min-width: 0;
}
label {
  display: block;
  margin: 18px 0 8px;
  font-size: 0.875rem;
}
input {
  display: block;
  width: 100%;
  min-width: 0;
  margin-top: 8px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--background, #fafbf9);
  color: var(--text, #1c342b);
  -webkit-text-fill-color: var(--text, #1c342b);
  font: inherit;
  font-size: 16px;
}
.recovery-password {
  display: flex;
  align-items: stretch;
  gap: 8px;
}
.recovery-password input {
  margin: 0;
  flex: 1;
}
.recovery-password button {
  flex-shrink: 0;
  min-width: 52px;
  border: 0;
  border-radius: 8px;
  background: #edf2e8;
  color: var(--primary);
}
.recovery-help {
  font-size: 0.8125rem;
  line-height: 1.7;
  color: var(--muted);
}
.recovery-error {
  font-size: 0.875rem;
  color: #9f4038;
  line-height: 1.65;
}
.button {
  min-height: 44px;
  width: 100%;
  margin-top: 12px;
}
a {
  color: var(--primary);
  font-size: 0.875rem;
}
@media (max-width: 600px) {
  .recovery-page {
    padding: 20px 12px;
  }
  .recovery-card {
    padding: 22px;
  }
}
</style>
