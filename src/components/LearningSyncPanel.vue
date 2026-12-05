<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import AppDialog from "./AppDialog.vue";
import AppIcon from "./AppIcon.vue";
import { useLearningStore } from "../stores/learning";
import { questionById } from "../data/content";
import type { LearningSyncIssue } from "../domain/learning-sync";
const learning = useLearningStore(), router = useRouter();
const setupOpen = ref(false), guestOpen = ref(false), issueId = ref(""), resumeId = ref(""),
  choice = ref<"local" | "empty" | "guest">("local"), merged = ref(""), actionError = ref(""), working = ref(false);
const issue = computed(() => learning.syncIssues.find((item) => item.acknowledgement.opId === issueId.value));
const textIssue = computed(() => issue.value?.operation.type === "field.set" && ["note", "draft", "evidence"].includes(issue.value.operation.field));
const deviceSessions = computed(() => Object.values(learning.syncLocal.projection.devices).filter((device) => device.session && !device.session.completedAt));
const status = computed(() => !learning.accountId ? "访客记录保存在本机" : !learning.syncAvailable || learning.syncStatus?.enabled === false ? "当前部署未开启同步" :
  !learning.online ? "离线，修改保存在本机" : learning.syncing ? "正在同步" : learning.syncPaused ? "等待确认本机记录" :
  !learning.syncLocal.joined ? "尚未接入" : learning.syncIssues.length ? "有记录需要合并" : learning.pendingSyncCount ? "有记录待同步" : "已接入账号同步");
watch(() => learning.accountId, () => { setupOpen.value = guestOpen.value = false; issueId.value = resumeId.value = ""; });
function showSetup(event: MouseEvent) { (event.currentTarget as HTMLElement).focus({ preventScroll: true }); setupOpen.value = true; }
function title(value: LearningSyncIssue) {
  const op = value.operation;
  if (op.type === "field.set") return ({ bookmark: "收藏", note: "题目笔记", draft: "回答要点", evidence: "面试要点", goal: "每日目标" })[op.field] +
    (op.field === "goal" ? "" : " · " + (questionById.get(op.entityId)?.prompt || op.entityId).slice(0, 45));
  return op.type.startsWith("session.") ? "练习记录" : "待核对记录";
}
function incoming(value: LearningSyncIssue) {
  const op = value.operation;
  return op.type === "field.set" ? op.value : "session" in op ? op.session : op;
}
function display(value: unknown) {
  if (typeof value === "boolean") return value ? "已收藏" : "未收藏";
  if (value === null || value === undefined || value === "") return "（空）";
  if (typeof value === "object" && value && "title" in value) return String(value.title);
  return typeof value === "object" ? "记录内容已保留，可导出备份查看。" : String(value);
}
function showIssue(value: LearningSyncIssue, event: MouseEvent) {
  (event.currentTarget as HTMLElement).focus({ preventScroll: true });
  issueId.value = value.acknowledgement.opId; merged.value = String(incoming(value) ?? ""); actionError.value = "";
}
async function action(run: () => Promise<unknown>) {
  if (working.value) return;
  working.value = true; actionError.value = "";
  try { await run(); } catch (error) { actionError.value = error instanceof Error ? error.message : "操作失败，请重试。"; }
  finally { working.value = false; }
}
async function enroll() {
  await action(() => learning.enrollSync(learning.syncStatus?.baselineVersion ? "account" : choice.value));
  if (learning.syncLocal.joined) setupOpen.value = false;
}
async function resolve(useLocal: boolean) {
  const value = issue.value; if (!value) return;
  await action(() => learning.resolveSyncIssue(value, useLocal ? "local" : "account", textIssue.value ? merged.value : undefined));
  if (!actionError.value) issueId.value = "";
}
async function retry() {
  const value = issue.value; if (!value) return;
  await action(() => learning.retryRejected(value, textIssue.value ? merged.value : undefined));
  if (!actionError.value) issueId.value = "";
}
async function resume() {
  await action(async () => { if (await learning.resumeDeviceSession(resumeId.value)) { resumeId.value = ""; await router.push("/practice?resume=1"); } });
}
function download(data: string, id: string) {
  const url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = "interview-study-saved-" + id + ".json"; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
</script>
<template>
  <section class="panel learning-sync-panel" aria-label="跨端同步">
    <header><AppIcon name="history" :size="20" /><h2>跨端同步</h2></header>
    <p class="sync-status" role="status">{{ status }}<span v-if="learning.saving"> · 正在保存到本机</span></p>
    <template v-if="learning.syncAvailable && learning.syncStatus?.enabled">
      <p v-if="!learning.syncLocal.joined" class="sync-muted">首次接入先保存本机备份，再选择账号记录的起点。其他设备的历史次数与 XP 不会重复累加。</p>
      <div v-if="!learning.syncLocal.joined" class="sync-actions"><button class="button button-primary" :disabled="learning.syncing || !learning.online" @click="showSetup">接入跨端同步</button></div>
      <template v-else>
        <p class="sync-muted">{{ learning.pendingSyncCount }} 条待提交 · {{ learning.syncIssues.length }} 条待处理。离线修改会在联网后继续提交。</p>
        <div v-if="learning.syncPaused" class="sync-import">
          <strong>确认本机记录的同步方式</strong>
          <p>本机副本已保留。可提交笔记、收藏、回答要点、目标和完成记录；历史次数与 XP 以账号为准，不合并旧汇总。</p>
          <div class="sync-actions"><button class="button button-primary" :disabled="working || !learning.online" @click="action(() => learning.finishLocalImport(true))">提交可合并内容</button><button class="button" :disabled="working" @click="action(() => learning.finishLocalImport(false))">恢复账号记录</button></div>
        </div>
        <div v-else class="sync-actions"><button class="button" :disabled="learning.syncing || !learning.online" @click="learning.syncNow">立即同步</button><button class="sync-text-button" :disabled="learning.syncing" @click="guestOpen = true">导入本机访客记录</button></div>
        <ul v-if="learning.syncIssues.length" class="sync-issues"><li v-for="item in learning.syncIssues" :key="item.acknowledgement.opId"><div><strong>{{ title(item) }}</strong><p>{{ item.acknowledgement.message || (item.acknowledgement.status === 'conflict' ? '两份修改都已保留' : '这条记录尚未提交') }}</p></div><button class="button button-small" @click="showIssue(item, $event)">处理</button></li></ul>
        <div v-if="deviceSessions.length" class="sync-devices"><h3>设备上的未完成练习</h3><article v-for="device in deviceSessions" :key="device.deviceId"><div><strong>{{ device.session?.title }}</strong><p>{{ device.deviceId === learning.syncLocal.deviceId ? '当前设备' : '设备 ' + device.deviceId.slice(-6) }} · {{ (device.session?.index || 0) + 1 }}/{{ device.session?.questionIds.length }} 题</p></div><button v-if="device.deviceId !== learning.syncLocal.deviceId" class="button button-small" :disabled="learning.syncPaused || !learning.online" @click="resumeId = device.deviceId">接续这份练习</button><RouterLink v-else to="/practice?resume=1" class="button button-small">继续</RouterLink></article></div>
      </template>
    </template>
    <button v-if="learning.syncAvailable && (!learning.syncStatus || learning.syncError)" class="sync-text-button" @click="learning.refreshSyncStatus">刷新同步状态</button>
    <p v-if="learning.syncError || actionError" class="sync-error" role="alert">{{ learning.syncError || actionError }}</p>
    <div v-if="learning.syncCursorInvalid" class="sync-import"><p>账号记录的同步位置已变化。先保存本机备份，再完整拉取账号记录，最后按原请求标识重放待提交操作。</p><button class="button" :disabled="working || learning.syncing || !learning.online" @click="action(learning.rebuildFromAccount)">从账号重新拉取</button></div>
    <p v-if="learning.syncNotice" class="sync-muted" role="status">{{ learning.syncNotice }}</p>
    <details v-if="learning.localBackups.length" class="sync-backups"><summary>已保存的本机备份（{{ learning.localBackups.length }}）</summary><button v-for="backup in [...learning.localBackups].reverse()" :key="backup.id" class="sync-backup-item" @click="download(backup.data, backup.id)"><AppIcon name="download" :size="16" /><span>{{ backup.label }}<small>{{ new Date(backup.createdAt).toLocaleString('zh-CN') }}</small></span></button></details>
  </section>
  <AppDialog v-model:open="setupOpen" label="接入跨端同步">
    <section class="sync-dialog"><header><h2>接入跨端同步</h2><button class="icon-button" aria-label="关闭同步接入" @click="setupOpen = false"><AppIcon name="close" /></button></header>
      <p>操作前自动保存本机备份，可从学习记录页下载。题库不会被替换。</p>
      <template v-if="learning.syncStatus?.baselineVersion"><p>账号已有记录。本机旧汇总保留在备份中，使用账号记录后，可单独合并笔记和收藏。</p><button class="button button-primary" :disabled="working || learning.syncing" @click="enroll">备份后使用账号记录</button></template>
      <template v-else><fieldset :disabled="working || learning.syncing"><legend>选择账号记录的起点</legend><label><input v-model="choice" type="radio" value="local" />使用当前账号的本机记录</label><label><input v-model="choice" type="radio" value="empty" />从空记录开始</label><label><input v-model="choice" type="radio" value="guest" />明确导入本机访客记录</label></fieldset><button class="button button-primary" :disabled="working || learning.syncing" @click="enroll">{{ learning.syncLocal.baselineAttempt ? '继续接入' : '备份后确认接入' }}</button></template>
      <p v-if="learning.syncLocal.baselineAttempt" role="status">基线分块上传：已提交 {{ learning.syncLocal.baselineAttempt.nextChunk || 0 }} 块。中断后可继续。</p>
      <button v-if="learning.syncLocal.baselineAttempt" class="sync-text-button" :disabled="working || learning.syncing" @click="action(learning.cancelBaselineUpload)">取消本次上传</button>
      <p v-if="learning.syncError || actionError" class="sync-error" role="alert">{{ learning.syncError || actionError }}</p>
    </section>
  </AppDialog>
  <AppDialog :open="!!issue" label="合并学习记录" @update:open="!$event && (issueId = '')">
    <section v-if="issue" class="sync-dialog">
      <header><h2>{{ title(issue) }}</h2><button class="icon-button" aria-label="关闭合并记录" @click="issueId = ''"><AppIcon name="close" /></button></header>
      <p v-if="issue.acknowledgement.status === 'rejected'" class="sync-error" role="alert">{{ issue.acknowledgement.message || '这条记录尚未提交，请核对内容后重试。' }}</p>
      <h3>账号内容</h3><p class="sync-value">{{ display(issue.acknowledgement.conflict?.current.value) }}</p>
      <h3>待合并内容</h3><p class="sync-value">{{ display(incoming(issue)) }}</p>
      <label v-if="textIssue">合并后的内容<textarea v-model="merged" aria-label="合并后的内容" rows="7" :maxlength="issue.operation.type === 'field.set' && issue.operation.field === 'evidence' ? 200000 : 100000"></textarea></label>
      <p class="sync-muted">确认前自动保存一份本机备份。账号再次修改时会保留新的冲突。</p>
      <div class="sync-actions">
        <button class="button" :disabled="working" @click="resolve(false)">使用账号内容</button>
        <button v-if="issue.acknowledgement.status === 'rejected' && ['attempt','field.set','session.save','session.complete'].includes(issue.operation.type)" class="button button-primary" :disabled="working || !learning.online" @click="retry">重试提交</button>
        <button v-else-if="issue.acknowledgement.status !== 'rejected' && ['field.set','session.save'].includes(issue.operation.type)" class="button button-primary" :disabled="working || !learning.online" @click="resolve(true)">{{ textIssue ? '保存合并结果' : '使用待合并内容' }}</button>
      </div>
      <p v-if="actionError" class="sync-error" role="alert">{{ actionError }}</p>
    </section>
  </AppDialog>
  <AppDialog :open="!!resumeId" label="接续设备练习" @update:open="!$event && (resumeId = '')"><section class="sync-dialog"><h2>接续这份练习</h2><p>先备份当前设备的记录，再接续选中的练习。原设备上的这份队列会标记为已接续；代码草稿继续留在各自设备。</p><div class="sync-actions"><button class="button" :disabled="working" @click="resumeId = ''">取消</button><button class="button button-primary" :disabled="working" @click="resume">确认接续</button></div><p v-if="actionError || learning.syncError" class="sync-error" role="alert">{{ actionError || learning.syncError }}</p></section></AppDialog>
  <AppDialog v-model:open="guestOpen" label="导入访客记录"><section class="sync-dialog"><h2>导入本机访客记录</h2><p>先备份当前账号的本机记录，再预览访客记录。完成后仍需单独确认向账号提交；访客的历史次数和 XP 不会加到已有账号汇总中。</p><div class="sync-actions"><button class="button" @click="guestOpen = false">取消</button><button class="button button-primary" :disabled="working" @click="action(async () => { await learning.prepareGuestImport(); if (!actionError) guestOpen = false; })">备份并预览访客记录</button></div><p v-if="actionError" class="sync-error" role="alert">{{ actionError }}</p></section></AppDialog>
</template>
<style scoped>
.learning-sync-panel { padding: 26px; }
.learning-sync-panel > header,.sync-dialog > header { display:flex;align-items:center;gap:10px; }
.learning-sync-panel h2,.sync-dialog h2 { font-size:18px;line-height:1.5;margin:0; }
.sync-dialog > header { justify-content:space-between; }
.sync-status { margin:16px 0 10px;color:var(--primary);font-size:14px; }
.sync-muted,.sync-issues p,.sync-devices p { color:var(--muted);font-size:13px;line-height:1.75; }
.sync-actions { display:flex;flex-wrap:wrap;gap:10px;margin:16px 0; }
.sync-actions .button,.sync-dialog .button { min-height:44px; }
.sync-text-button { min-height:44px;border:0;background:transparent;padding:8px 0;color:var(--primary);font:inherit;font-size:13px; }
.sync-error { color:#a43c35;font-size:14px;line-height:1.7;overflow-wrap:anywhere; }
.sync-import { padding:16px;border:1px solid var(--line);border-radius:9px;margin:16px 0; }
.sync-import p { font-size:13px;line-height:1.8;color:var(--muted); }
.sync-issues { list-style:none;padding:0;margin:18px 0; }.sync-issues li,.sync-devices article { display:flex;align-items:center;justify-content:space-between;gap:14px;padding:14px 0;border-top:1px solid var(--line); }.sync-issues strong,.sync-devices strong { font-size:13px;overflow-wrap:anywhere; }.sync-issues p,.sync-devices p { margin:5px 0; }.sync-devices h3 { font-size:14px;margin:24px 0 8px; }
.sync-backups { margin-top:18px;font-size:13px; }.sync-backups summary { min-height:40px;cursor:pointer;line-height:40px; }.sync-backup-item { width:100%;display:flex;align-items:center;gap:10px;border:0;border-top:1px solid var(--line);background:transparent;text-align:left;padding:12px 0;color:var(--primary);font:inherit; }.sync-backup-item small { display:block;color:var(--muted);margin-top:4px; }
.sync-dialog { margin-left:auto;width:min(520px,100vw);height:100%;padding:24px;overflow:auto;background:var(--surface,#fff); }.sync-dialog p { line-height:1.8;font-size:14px; }.sync-dialog fieldset { margin:18px 0;border:1px solid var(--line);border-radius:9px;padding:12px; }.sync-dialog fieldset label { display:flex;align-items:center;gap:9px;min-height:48px;font-size:14px; }.sync-dialog textarea { width:100%;min-height:140px;margin-top:8px;font:inherit;font-size:16px;line-height:1.7;padding:12px;border:1px solid var(--line);border-radius:8px; }.sync-dialog h3 { font-size:13px;margin-top:22px; }.sync-value { white-space:pre-wrap;overflow-wrap:anywhere;max-height:200px;overflow:auto;padding:12px;background:var(--background,#f7f9f7);border-radius:8px; }.sync-dialog .icon-button { width:44px;height:44px; }
@media(max-width:550px) { .learning-sync-panel {padding:22px;}.sync-dialog {padding:18px;} }
</style>
