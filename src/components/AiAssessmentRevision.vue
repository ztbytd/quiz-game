<script setup lang="ts">
import { computed, nextTick, ref, useId, onBeforeUnmount } from "vue";
import { api } from "../infrastructure/ai-client";
import { useAiStore } from "../stores/ai";

const props = defineProps<{ conversationId: string; messageId: string }>();
const emit = defineEmits<{ submitted: [answer: string] }>();
const ai = useAiStore();
const fieldId = useId();
const editing = ref(false),
  loading = ref(false),
  error = ref("");
const original = ref<string>(),
  draft = ref(""),
  field = ref<HTMLTextAreaElement>();
const unavailable = computed(
  () => !ai.enabled || ai.busy || ai.active || ai.sending || ai.memoryActive,
);
const controller = new AbortController();
onBeforeUnmount(() => controller.abort());

async function openEditor() {
  if (loading.value || unavailable.value) return;
  error.value = "";
  loading.value = true;
  try {
    if (original.value === undefined) {
      const source = await api<{ answer: string }>(
        `/conversations/${props.conversationId}/assessments/${props.messageId}`,
        {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(8000),
          ]),
        },
      );
      original.value = draft.value = source.answer;
    }
    editing.value = true;
    await nextTick();
    field.value?.focus();
  } catch (cause) {
    if (!controller.signal.aborted) error.value = (cause as Error).message;
  } finally {
    loading.value = false;
  }
}
async function submit() {
  const answer = draft.value.trim();
  if (
    unavailable.value ||
    !answer ||
    answer === original.value?.trim() ||
    ai.current?.id !== props.conversationId
  )
    return;
  const id = await ai.send(answer, {}, "assess", answer, props.messageId);
  if (id && !controller.signal.aborted) {
    editing.value = false;
    emit("submitted", answer);
  }
}
</script>
<template>
  <div class="assessment-revision">
    <button
      v-if="!editing"
      class="button button-small"
      type="button"
      :disabled="unavailable || loading"
      @click="openEditor"
    >
      {{ loading ? "正在读取作答…" : "改答后再评" }}
    </button>
    <form v-else @submit.prevent="submit">
      <label :for="fieldId">修改你的回答</label>
      <textarea
        :id="fieldId"
        ref="field"
        v-model="draft"
        rows="5"
        maxlength="12000"
        :readonly="ai.sending"
      ></textarea>
      <div class="revision-actions">
        <button
          class="button button-small"
          type="submit"
          :disabled="
            unavailable || !draft.trim() || draft.trim() === original?.trim()
          "
        >
          提交改答
        </button>
        <button
          class="button button-small"
          type="button"
          :disabled="ai.sending"
          @click="editing = false"
        >
          收起
        </button>
      </div>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>
<style scoped>
.assessment-revision {
  margin: 12px 0;
}
form {
  display: grid;
  gap: 8px;
}
label {
  font-weight: 600;
}
textarea {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  resize: vertical;
  font: inherit;
  font-size: 16px;
  line-height: 1.6;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.revision-actions {
  display: flex;
  gap: 8px;
}
</style>
