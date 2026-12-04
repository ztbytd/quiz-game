<script setup lang="ts">
defineProps<{
  pending: boolean;
  loading: boolean;
  changed: boolean;
  error: string;
  hasMore: boolean;
  legacy: boolean;
}>();
defineEmits<{ more: []; refresh: []; retry: [] }>();
</script>
<template>
  <div class="ai-history-status">
    <p v-if="pending || loading" role="status">正在读取会话…</p>
    <template v-else-if="changed">
      <p role="status">列表已更新，刷新结果</p>
      <button @click="$emit('refresh')">刷新会话列表</button>
    </template>
    <template v-else-if="error">
      <p role="alert">{{ error }}</p>
      <button @click="$emit('retry')">重试加载会话</button>
    </template>
    <button v-else-if="hasMore" @click="$emit('more')">加载更多会话</button>
    <p v-if="legacy" class="ai-history-legacy">
      当前服务使用旧版历史接口，仅搜索已加载会话的标题。
    </p>
  </div>
</template>
<style scoped>
.ai-history-status {
  color: var(--muted);
  font-size: 0.75rem;
  line-height: 1.7;
}
.ai-history-status p {
  padding: 8px 10px;
  overflow-wrap: anywhere;
}
.ai-history-status button {
  min-height: 44px;
  width: 100%;
  border: 0;
  border-radius: 7px;
  padding: 9px 10px;
  background: #e7ede2;
  color: var(--primary);
  text-align: center;
  font-size: 0.8125rem;
}
.ai-history-status button:hover {
  background: #dfe9d9;
}
.ai-history-legacy {
  font-size: 0.6875rem;
}
</style>
