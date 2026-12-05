<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api } from "../infrastructure/ai-client";
import type { BackupStatus } from "../../packages/contracts/backup";
const status = ref<BackupStatus>(),
  error = ref(""),
  loading = ref(false);
const title = computed(() =>
  status.value?.stale
    ? "备份需要检查"
    : {
        not_configured: "尚未配置",
        unverified: "尚无成功记录",
        running: "正在备份和校验",
        succeeded: "备份正常",
        failed: "备份失败",
      }[status.value?.state || "unverified"],
);
const date = (value?: string) =>
  value ? new Date(value).toLocaleString("zh-CN") : "暂无";
async function load() {
  loading.value = true;
  error.value = "";
  try {
    status.value = await api<BackupStatus>("/admin/backup-status");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "读取失败，请重试。";
  } finally {
    loading.value = false;
  }
}
onMounted(load);
</script>
<template>
  <section class="panel backup-status-card" aria-label="服务器备份">
    <header>
      <h2>服务器备份</h2>
      <button class="button button-small" :disabled="loading" @click="load">
        {{ loading ? "正在读取…" : "刷新状态" }}
      </button>
    </header>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="status">
      <p :role="status.state === 'failed' || status.stale ? 'alert' : 'status'">
        {{ title }}
      </p>
      <dl>
        <div>
          <dt>最近成功</dt>
          <dd>{{ date(status.lastSuccessAt) }}</dd>
        </div>
        <div>
          <dt>恢复演练</dt>
          <dd>
            {{
              status.restore?.status === "verified"
                ? date(status.restore.checkedAt)
                : "尚未验证"
            }}
          </dd>
        </div>
        <div v-if="status.restore?.status === 'verified'">
          <dt>演练结果</dt>
          <dd>
            核对 {{ status.restore.originalTablesVerified }} 张表，{{
              status.restore.seconds.toFixed(1)
            }}
            秒
          </dd>
        </div>
        <div v-if="status.retention">
          <dt>保留策略</dt>
          <dd>最近 {{ status.retention }} 份加密备份</dd>
        </div>
      </dl>
      <p v-if="status.lastError" class="backup-error">{{ status.lastError }}</p>
      <details v-if="status.latestBundleName">
        <summary>备份文件</summary>
        <p class="backup-file">{{ status.latestBundleName }}</p>
      </details>
      <p class="muted small">
        备份保存在同一台服务器。整机或磁盘损坏时仍可能丢失。
      </p>
    </template>
  </section>
</template>
<style scoped>
.backup-status-card {
  padding: 22px;
  margin-bottom: 22px;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
h2 {
  margin: 0;
  font-size: 1.05rem;
}
header button {
  min-height: 44px;
}
dl {
  margin: 14px 0;
  font-size: 0.875rem;
}
dl div {
  display: flex;
  align-items: baseline;
  gap: 16px;
  justify-content: space-between;
  padding: 6px 0;
}
dt {
  color: var(--muted);
  flex-shrink: 0;
}
dd {
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
}
.backup-error {
  color: #9f4038;
  font-size: 0.875rem;
}
.backup-file {
  overflow-wrap: anywhere;
  font-size: 0.8125rem;
}
summary {
  font-size: 0.875rem;
  color: var(--primary);
  padding: 8px 0;
  cursor: pointer;
}
</style>
