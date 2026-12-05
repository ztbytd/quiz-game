import { computed, onScopeDispose, ref } from "vue";
import { defineStore } from "pinia";
import {
  questionById,
  knownQuestionIds,
  restoreContent,
  addPersonal,
  validateBank,
} from "@/data/content";
import type { Grade, ProgressSnapshot, StudySession } from "@/domain/types";
import {
  emptyProgress,
  emptyRecord,
  localDateKey,
  parseBackup,
  progressStats,
  reviewRecord,
  validateProgress,
} from "@/domain/progress";
import {
  acquireWriterLease,
  createProgressRepository,
  type WriterLease,
  type LocalLearningBackup,
} from "@/infrastructure/progress-repository";
import { api } from "../infrastructure/ai-client";
import { applyLearningSyncPage, emptyLearningSync, enqueueLearningOperation, optimisticLearningProgress,
  selectLearningBatch, sessionWithSnapshots, shanghaiDayKey, operationEntity, baselineChunks, LearningOperationTooLarge,
  type LearningSyncLocal, type LearningSyncIssue } from "../domain/learning-sync";
import { learningFieldKey, type LearningOperation, type LearningField, type LearningSyncStatus,
  type LearningSyncResult, type LearningBaselineUpload, type LearningBaselineData } from "../../packages/contracts/learning-sync";

import {
  PENDING_JOURNAL_KEY,
  learningDatabaseName,
} from "../infrastructure/learning-storage";
export { PENDING_JOURNAL_KEY } from "../infrastructure/learning-storage";
interface PendingJournal {
  version: 1;
  revision: number;
  progress: ProgressSnapshot;
  sync?: LearningSyncLocal;
}

export const useLearningStore = defineStore("learning", () => {
  const progress = ref(emptyProgress()),
    ready = ref(false),
    persistError = ref(""),
    storageNotice = ref("");
  const readOnly = ref(false),
    readonlyReason = ref("");
  function deviceIdentity() {
    try {
      let value = localStorage.getItem("zhixu-learning-device");
      if (!value) { value = crypto.randomUUID(); localStorage.setItem("zhixu-learning-device", value); }
      return value;
    } catch { return crypto.randomUUID(); }
  }
  const syncLocal = ref<LearningSyncLocal>(emptyLearningSync(deviceIdentity()));
  const syncAvailable = ref(false), syncStatus = ref<LearningSyncStatus>(), syncing = ref(false),
    syncCursorInvalid = ref(false),
    syncError = ref(""), syncNotice = ref(""), localBackups = ref<LocalLearningBackup[]>([]),
    online = ref(typeof navigator === "undefined" || navigator.onLine !== false), saving = ref(false);
  let syncEpoch = 0, syncController: AbortController | undefined,
    syncTimer: ReturnType<typeof setTimeout> | undefined, syncRunning: Promise<void> | undefined;
  const ids = knownQuestionIds;
  const accountId = ref(
    typeof localStorage === "undefined"
      ? ""
      : localStorage.getItem("zhixu-active-account") || "",
  );
  let repository = createProgressRepository(
    learningDatabaseName(accountId.value),
  );
  let pendingJournalKey = accountId.value
    ? `${PENDING_JOURNAL_KEY}:${accountId.value}`
    : PENDING_JOURNAL_KEY;
  let initializing: Promise<void> | undefined,
    importing = false, switching = false, accountSwitchVersion = 0;
  let unreadableStoredData: unknown,
    unreadableSyncData: unknown,
    unreadableJournal: string | undefined,
    recoveryRequired = false;
  let revision = 0,
    lease: WriterLease | undefined;
  const copy = () =>
    JSON.parse(JSON.stringify(progress.value)) as ProgressSnapshot;
  const clock = ref(new Date()),
    updateClock = () => {
      clock.value = new Date();
    };
  const timer =
    typeof window !== "undefined"
      ? window.setInterval(updateClock, 60000)
      : undefined;
  function releaseWriter() {
    stopSync();
    if (lease?.writable) {
      readOnly.value = true;
      readonlyReason.value = "此窗口已暂停编辑，请刷新后继续。";
      lease.release();
      lease = undefined;
    }
  }
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", updateClock);
  if (typeof window !== "undefined")
    window.addEventListener("pagehide", releaseWriter);
  function connectionChanged() { online.value = navigator.onLine !== false; if (online.value) scheduleSync(); }
  function syncVisible() { if (document.visibilityState === "visible") scheduleSync(); }
  const syncRefreshTimer = typeof window === "undefined" || typeof document === "undefined" ? undefined : window.setInterval(() => {
    if (document.visibilityState === "visible") scheduleSync();
  }, 20000);
  if (typeof window !== "undefined") {
    window.addEventListener("online", connectionChanged); window.addEventListener("offline", connectionChanged);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", syncVisible);
  }
  onScopeDispose(() => {
    releaseWriter();
    if (timer !== undefined) window.clearInterval(timer);
    if (syncRefreshTimer !== undefined) window.clearInterval(syncRefreshTimer);
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", updateClock);
    if (typeof window !== "undefined")
      window.removeEventListener("pagehide", releaseWriter);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", connectionChanged); window.removeEventListener("offline", connectionChanged);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", syncVisible);
    }
  });
  const stats = computed(() => progressStats(progress.value, clock.value, syncLocal.value.joined ? shanghaiDayKey : localDateKey));
  const syncPaused = computed(() => !!(syncLocal.value.imported || syncLocal.value.needsReview));
  const syncIssues = computed(() => syncLocal.value.issues);
  const pendingSyncCount = computed(() => syncLocal.value.outbox.length);
  const records = computed(() => progress.value.records);
  const ensureRecord = (id: string) => {
    if (!ids.has(id) && !syncLocal.value.projection.progress.records[id]) throw new Error("题目不存在");
    return (progress.value.records[id] ??= emptyRecord());
  };
  const getRecord = (id: string) => progress.value.records[id] || emptyRecord();
  function report(error: unknown) {
    persistError.value =
      "本机保存失败，请导出备份后重试。" +
      (error instanceof Error ? " " + error.message : "");
  }
  const nextRevision = () => (revision = Math.max(revision + 1, Date.now()));
  function readJournal(key = pendingJournalKey, sync = syncLocal.value): PendingJournal | undefined {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    try {
      const value = JSON.parse(raw) as PendingJournal;
      if (
        value.version !== 1 ||
        !Number.isSafeInteger(value.revision) ||
        value.revision < 1
      )
        throw new Error("journal version");
      return {
        version: 1,
        revision: value.revision,
        progress: validateProgress(value.progress, acceptedIds(value.sync || sync)),
        ...(value.sync ? { sync: validateLocalSync(value.sync) } : {}),
      };
    } catch (error) {
      unreadableJournal = raw;
      throw error;
    }
  }
  function clearJournal(committedRevision: number) {
    const raw = localStorage.getItem(pendingJournalKey);
    if (!raw) return;
    const pending = JSON.parse(raw) as PendingJournal;
    if (pending.version === 1 && pending.revision <= committedRevision)
      localStorage.removeItem(pendingJournalKey);
  }
  function persist() {
    if (recoveryRequired || readOnly.value) return;
    const snapshot = copy(),
      current = nextRevision();
    const syncSnapshot = JSON.parse(JSON.stringify(syncLocal.value)) as LearningSyncLocal;
    const journal = JSON.stringify({ version: 1, revision: current, progress: snapshot, sync: syncSnapshot } satisfies PendingJournal);
    try {
      localStorage.setItem(
        pendingJournalKey,
        journal,
      );
    } catch (error) {
      report(error);
      // Large baseline uploads can exceed localStorage while IndexedDB still has room.
      // Small edits keep the existing synchronous journal recovery guarantee.
      if (journal.length < 1_000_000) return;
    }
    saving.value = true;
    void repository
      .save(snapshot, current, syncSnapshot)
      .then(() => {
        clearJournal(current);
        if (current === revision) persistError.value = "";
      })
      .catch(report).finally(() => { if (current === revision) saving.value = false; });
  }
  function acceptedIds(local = syncLocal.value) {
    return new Set([...ids, ...Object.keys(local.projection.progress.records), ...Object.keys(local.projection.questionSnapshots)]);
  }
  function validateLocalSync(raw: unknown): LearningSyncLocal {
    const value = JSON.parse(JSON.stringify(raw)) as LearningSyncLocal;
    if (value?.version !== 1 || typeof value.deviceId !== "string" || typeof value.joined !== "boolean" ||
      !/^\d+$/.test(value.serverSeq) || !Array.isArray(value.outbox) || !Array.isArray(value.issues) ||
      !value.projection?.progress || !value.projection.fieldVersions || !value.projection.devices || !value.projection.questionSnapshots)
      throw new Error("本机同步队列无法识别，请先导出备份。");
    const safeIds = acceptedIds(value);
    value.projection.progress = validateProgress(value.projection.progress, safeIds);
    if (value.staging) value.staging.projection.progress = validateProgress(value.staging.projection.progress,
      new Set([...safeIds, ...Object.keys(value.staging.projection.progress.records)]));
    if (new Set(value.outbox.map((item) => item.operation?.opId)).size !== value.outbox.length ||
      value.outbox.some((item) => !item.operation?.opId || item.operation.deviceId !== value.deviceId || typeof item.attempted !== "boolean"))
      throw new Error("本机同步请求标识无法识别，请先导出备份。");
    return value;
  }
  function stopSync() {
    syncEpoch++; syncController?.abort(); syncController = undefined;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = undefined; syncing.value = false; syncRunning = undefined;
  }
  function scheduleSync() {
    if (syncTimer) clearTimeout(syncTimer);
    if (syncAvailable.value && syncLocal.value.joined && !syncPaused.value && !syncCursorInvalid.value && online.value && !readOnly.value)
      syncTimer = setTimeout(() => { syncTimer = undefined; void syncNow(); }, 350);
  }
  function queue(operation: LearningOperation) {
    if (!syncLocal.value.joined || syncPaused.value) return;
    enqueueLearningOperation(syncLocal.value, operation);
    scheduleSync();
  }
  const newOperation = () => ({ opId: crypto.randomUUID(), deviceId: syncLocal.value.deviceId, source: "local" as const });
  function versionOf(id: string) {
    return progress.value.session?.questionSnapshots?.[id]?.version || questionById.get(id)?.version ||
      syncLocal.value.projection.questionSnapshots[id]?.version || 1;
  }
  function queueField(field: LearningField, entityId: string, value: string | number | boolean,
    extra: { source?: "local" | "guest" | "backup"; confirmedImport?: boolean; resolvesOpId?: string } = {}) {
    queue({ ...newOperation(), ...extra, type: "field.set", field, entityId, value,
      baseVersion: syncLocal.value.projection.fieldVersions[learningFieldKey(field, entityId)] || 0,
      ...(["bookmark", "note", "draft"].includes(field) ? { questionVersion: versionOf(entityId) } : {}) });
  }
  async function requestSync<T>(path: string, method = "GET", body?: unknown) {
    const owner = accountId.value, epoch = syncEpoch;
    const controller = new AbortController(); syncController = controller;
    const value = await api<T>(path, { method, body,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    if (owner !== accountId.value || epoch !== syncEpoch) throw new Error("账号已切换，同步响应已忽略。");
    return value;
  }
  async function refreshSyncStatus() {
    if (!syncAvailable.value || !accountId.value) return;
    syncError.value = "";
    const owner = accountId.value, epoch = syncEpoch;
    try {
      syncStatus.value = await requestSync<LearningSyncStatus>("/learning/status?" + new URLSearchParams({ deviceId: syncLocal.value.deviceId }));
      return syncStatus.value;
    } catch (error) { if (owner === accountId.value && epoch === syncEpoch) syncError.value = error instanceof Error ? error.message : "同步状态读取失败。"; }
  }
  async function configureSync(owner: string, enabled: boolean) {
    if (owner !== accountId.value) return;
    stopSync(); syncAvailable.value = enabled && !!owner;
    syncStatus.value = undefined; syncError.value = "";
    if (!syncAvailable.value) return;
    const status = await refreshSyncStatus();
    if (status?.enabled && status.enrolled && syncLocal.value.joined && !syncPaused.value)
      await syncNow();
  }
  async function commitLocal() { persist(); await repository.flush(); if (persistError.value) throw new Error(persistError.value); }
  function availableBatch() {
    for (;;) {
      try { return selectLearningBatch(syncLocal.value); }
      catch (error) {
        if (!(error instanceof LearningOperationTooLarge)) throw error;
        const entry = syncLocal.value.outbox.find((item) => item.operation.opId === error.opId);
        if (!entry) throw error;
        syncLocal.value.outbox = syncLocal.value.outbox.filter((item) => item !== entry);
        syncLocal.value.issues.push({ operation: entry.operation, acknowledgement: {
          opId: error.opId, serverSeq: syncLocal.value.serverSeq, status: "rejected", code: "LOCAL_OPERATION_TOO_LARGE", message: error.message,
        } });
      }
    }
  }
  async function syncNow() {
    if (syncRunning) return syncRunning;
    if (!syncAvailable.value || !syncStatus.value?.enabled || !syncLocal.value.joined || syncPaused.value ||
      !online.value || readOnly.value || importing || recoveryRequired || syncCursorInvalid.value) return;
    const owner = accountId.value, epoch = syncEpoch;
    const valid = () => owner === accountId.value && epoch === syncEpoch;
    syncRunning = (async () => {
      syncing.value = true; syncError.value = "";
      try {
        let rounds = 0;
        do {
          const local = syncLocal.value;
          const batch = local.staging || local.rebuilding ? [] : availableBatch();
          for (const entry of batch) entry.attempted = true;
          // An uncertain response must always replay this same immutable request.
          if (batch.length || local.issues.some((issue) => issue.acknowledgement.code === "LOCAL_OPERATION_TOO_LARGE")) await commitLocal();
          if (!valid()) return;
          const page = await requestSync<LearningSyncResult>("/learning/sync", "POST", {
            deviceId: local.deviceId, operations: batch.map((entry) => entry.operation), limit: 100,
            ...(local.staging ? { cursor: local.staging.cursor } : { afterSeq: local.serverSeq }),
          });
          if (!valid()) return;
          if (!local.staging && !page.events.length && !page.acknowledgements.length && page.upperSeq === local.serverSeq) break;
          const completed = applyLearningSyncPage(syncLocal.value, page);
          if (completed) {
            syncLocal.value.rebuilding = false;
            for (const [id, question] of Object.entries(syncLocal.value.projection.questionSnapshots)) {
              if (!ids.has(id) && question?.id === id) ids.add(id);
            }
            progress.value = optimisticLearningProgress(syncLocal.value, progress.value);
            progress.value = validateProgress(copy(), acceptedIds());
          }
          await commitLocal();
          if (!valid()) return;
          rounds++;
          if (completed && !availableBatch().length) break;
        } while (rounds < 100);
        syncNotice.value = syncLocal.value.issues.length ? "部分记录需要你选择保留方式。" : "学习记录已同步。";
      } catch (error) {
        if (valid()) {
          syncCursorInvalid.value = !!error && typeof error === "object" && "code" in error && error.code === "SYNC_CURSOR_INVALID";
          syncError.value = error instanceof Error ? error.message : "同步失败，待提交记录已保留在本机。";
        }
      } finally {
        if (valid()) { syncing.value = false; syncRunning = undefined; }
      }
    })();
    return syncRunning;
  }
  async function rebuildFromAccount() {
    if (!editable() || syncing.value || !syncAvailable.value || !syncLocal.value.joined || !online.value) return;
    const owner = accountId.value, epoch = syncEpoch;
    await backupLocal("从账号重新拉取前的完整本机记录");
    if (owner !== accountId.value || epoch !== syncEpoch) return;
    stopSync(); syncCursorInvalid.value = false; syncError.value = "";
    syncLocal.value.serverSeq = "0"; syncLocal.value.staging = undefined; syncLocal.value.rebuilding = true;
    await commitLocal(); await syncNow();
  }
  async function backupLocal(label: string) {
    const owner = accountId.value, target = repository;
    if (recoveryRequired) await target.flush().catch(() => {});
    else await commitLocal();
    if (owner !== accountId.value || target !== repository) throw new Error("账号已切换，已停止备份操作。");
    const backup = await target.backup(await exportData(), label);
    if (owner !== accountId.value || target !== repository) throw new Error("账号已切换，已停止备份操作。");
    localBackups.value = await target.backups();
    return backup;
  }
  async function hashText(text: string) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, "0")).join("");
  }
  function baselineData(value: ProgressSnapshot): LearningBaselineData {
    const { code: _code, ...progress } = JSON.parse(JSON.stringify(value)) as ProgressSnapshot;
    return { progress, questionVersions: Object.fromEntries(Object.keys(value.records).map((id) => [id, versionOf(id)])) };
  }
  async function enrollSync(choice: "account" | "local" | "empty" | "guest") {
    if (!syncAvailable.value || !syncStatus.value?.enabled || !accountId.value || syncLocal.value.joined || importing || syncing.value || readOnly.value || recoveryRequired) return;
    importing = true; syncing.value = true; syncError.value = "";
    const owner = accountId.value, epoch = syncEpoch;
    const valid = () => owner === accountId.value && epoch === syncEpoch;
    try {
      await backupLocal("接入同步前的本机记录");
      if (!valid()) return;
      if (choice === "account") {
        await requestSync("/learning/enroll", "POST", { deviceId: syncLocal.value.deviceId,
          baselineVersion: syncStatus.value.baselineVersion, choice: "account", backupConfirmed: true });
      } else {
        let attempt = syncLocal.value.baselineAttempt;
        if (!attempt) {
          let value = copy();
          if (choice === "guest") {
            const guest = await createProgressRepository(learningDatabaseName()).loadState();
            value = guest.progress ? validateProgress(guest.progress, ids) : emptyProgress();
            await repository.backup(JSON.stringify({ app: "interview-workbench", exportVersion: 2, progress: value }), "用户选择接入的访客记录");
          }
          const payload = JSON.stringify(baselineData(choice === "empty" ? emptyProgress() : value));
          if (new TextEncoder().encode(payload).length > 48 * 1024 * 1024) throw new Error("本机记录超过单次基线上传上限，请先导出备份并整理后接入。");
          attempt = { opId: crypto.randomUUID(), choice: choice === "empty" ? "empty" : "local",
            source: choice === "guest" ? "guest" : "account", fingerprint: await hashText(payload), payload };
          syncLocal.value.baselineAttempt = attempt; await commitLocal();
        }
        const chunks = baselineChunks(attempt.payload);
        const started = await requestSync<LearningBaselineUpload>("/learning/baseline", "POST", {
          opId: attempt.opId, deviceId: syncLocal.value.deviceId, choice: attempt.choice, expectedVersion: 0,
          fingerprint: attempt.fingerprint, backupConfirmed: true, source: attempt.source,
          ...(attempt.source === "guest" ? { guestConsent: true } : {}),
          ...(attempt.choice === "local" ? { payloadHash: attempt.fingerprint,
            totalBytes: new TextEncoder().encode(attempt.payload).length, chunkCount: chunks.length } : {}),
        });
        if (!valid()) return;
        attempt.uploadId = started.uploadId; await commitLocal();
        if (started.status !== "completed") {
          for (let index = started.nextMissingChunk || 0; index < chunks.length; index++) {
            await requestSync(`/learning/baseline/${encodeURIComponent(started.uploadId)}/chunks/${index}`, "PUT", { text: chunks[index] });
            if (!valid()) return;
            attempt.nextChunk = index + 1; await commitLocal();
          }
          await requestSync(`/learning/baseline/${encodeURIComponent(started.uploadId)}/complete`, "POST", { deviceId: syncLocal.value.deviceId });
        }
      }
      if (!valid()) return;
      const deviceId = syncLocal.value.deviceId;
      syncLocal.value = emptyLearningSync(deviceId); syncLocal.value.joined = true;
      // This device's unfinished queue and code stay in place; old totals are backed up.
      await commitLocal();
      await refreshSyncStatus();
    } catch (error) { if (valid()) syncError.value = error instanceof Error ? error.message : "接入失败，可重试继续上传。"; }
    finally { if (valid()) { importing = false; syncing.value = false; } }
    if (valid() && syncLocal.value.joined) await syncNow();
  }
  async function cancelBaselineUpload() {
    const attempt = syncLocal.value.baselineAttempt;
    if (!attempt || syncing.value) return;
    const owner = accountId.value, epoch = syncEpoch;
    if (attempt.uploadId) await requestSync(`/learning/baseline/${encodeURIComponent(attempt.uploadId)}`, "DELETE");
    if (owner !== accountId.value || epoch !== syncEpoch) return;
    syncLocal.value.baselineAttempt = undefined; persist(); syncNotice.value = "上传已取消，本机记录和备份保留。";
  }
  async function resolveSyncIssue(issue: LearningSyncIssue, choice: "account" | "local", value?: string | number | boolean) {
    if (!editable() || !syncLocal.value.joined || syncPaused.value) return;
    const index = syncLocal.value.issues.findIndex((item) => item.acknowledgement.opId === issue.acknowledgement.opId);
    if (index < 0) return;
    const owner = accountId.value, epoch = syncEpoch;
    await backupLocal("解决同步冲突前的记录");
    if (owner !== accountId.value || epoch !== syncEpoch) return;
    syncLocal.value.issues.splice(index, 1);
    if (choice === "account") {
      if (issue.acknowledgement.status !== "rejected")
        queue({ ...newOperation(), type: "conflict.dismiss", conflictOpId: issue.acknowledgement.opId });
    } else {
      const operation = issue.operation;
      if (operation.type === "field.set") queueField(operation.field, operation.entityId, value ?? operation.value,
        { resolvesOpId: issue.acknowledgement.opId });
      else if (operation.type === "session.save" || operation.type === "session.complete")
        queue({ ...operation, ...newOperation(), resolvesOpId: issue.acknowledgement.opId });
      else throw new Error("这条记录无法直接合并，请保留备份并使用账号记录。");
    }
    progress.value = optimisticLearningProgress(syncLocal.value, progress.value); persist(); await syncNow();
  }
  async function retryRejected(issue: LearningSyncIssue, value?: string) {
    if (issue.acknowledgement.status !== "rejected" || !editable() || syncPaused.value) return;
    const owner = accountId.value, epoch = syncEpoch;
    await backupLocal("重试提交前的本机记录");
    if (owner !== accountId.value || epoch !== syncEpoch) return;
    const operation = JSON.parse(JSON.stringify(issue.operation)) as LearningOperation;
    if (operation.type === "field.set") {
      if (value !== undefined && typeof operation.value === "string") operation.value = value;
      if (operation.questionVersion) operation.questionVersion = versionOf(operation.entityId);
      delete operation.resolvesOpId;
    } else if (operation.type === "session.save" || operation.type === "session.complete") delete operation.resolvesOpId;
    else if (operation.type === "attempt") operation.questionVersion = versionOf(operation.questionId);
    else throw new Error("这条设备操作需要重新选择练习，请先保留备份。");
    syncLocal.value.issues = syncLocal.value.issues.filter((item) => item.acknowledgement.opId !== issue.acknowledgement.opId);
    queue({ ...operation, opId: crypto.randomUUID(), deviceId: syncLocal.value.deviceId });
    progress.value = optimisticLearningProgress(syncLocal.value, progress.value); persist(); await syncNow();
  }
  async function resumeDeviceSession(deviceId: string) {
    const source = syncLocal.value.projection.devices[deviceId];
    if (!source?.session || !editable() || !syncLocal.value.joined || syncPaused.value) return false;
    const owner = accountId.value, epoch = syncEpoch;
    await backupLocal("接续其他设备练习前的记录");
    if (owner !== accountId.value || epoch !== syncEpoch) return false;
    const operation = { ...newOperation(), type: "session.resume" as const, sourceDeviceId: deviceId, sourceVersion: source.version,
      baseVersion: syncLocal.value.projection.devices[syncLocal.value.deviceId]?.version || 0 };
    queue(operation);
    persist(); await syncNow();
    if (syncError.value || syncLocal.value.outbox.some((item) => item.operation.opId === operation.opId) ||
      syncLocal.value.issues.some((issue) => issue.acknowledgement.opId === operation.opId)) return false;
    const own = syncLocal.value.projection.devices[syncLocal.value.deviceId];
    if (!own?.session || own.session.id !== source.session.id) return false;
    progress.value.session = JSON.parse(JSON.stringify(own.session)); persist(); return true;
  }
  async function finishLocalImport(submitFields: boolean) {
    if (!syncLocal.value.joined || !syncPaused.value || !editable()) return;
    const owner = accountId.value, epoch = syncEpoch, importedProgress = copy();
    await backupLocal(submitFields ? "向账号提交导入内容前的记录" : "恢复账号同步前的本机副本");
    if (owner !== accountId.value || epoch !== syncEpoch) return;
    syncLocal.value.imported = syncLocal.value.needsReview = false;
    if (submitFields) {
      const extra = { source: syncLocal.value.importSource || "backup" as const, confirmedImport: true };
      const base = optimisticLearningProgress(syncLocal.value, importedProgress);
      for (const [id, record] of Object.entries(importedProgress.records)) {
        for (const field of ["note", "draft", "bookmark"] as const) {
          const value = field === "bookmark" ? record.bookmarked : record[field];
          const before = field === "bookmark" ? base.records[id]?.bookmarked || false : base.records[id]?.[field] || "";
          if (value !== before) queueField(field, id, value, extra);
        }
      }
      for (const [id, text] of Object.entries(importedProgress.evidence))
        if (text !== (base.evidence[id] || "")) queueField("evidence", id, text, extra);
      if (importedProgress.dailyGoal !== base.dailyGoal) queueField("goal", "dailyGoal", importedProgress.dailyGoal, extra);
      for (const session of importedProgress.history)
        if (!base.history.some((item) => item.id === session.id && JSON.stringify(item) === JSON.stringify(session)))
          queue({ ...newOperation(), ...extra, type: "session.complete", session: sessionWithSnapshots(session, (id) => questionById.get(id)) });
      if (importedProgress.session) queue({ ...newOperation(), ...extra, type: "session.save",
        baseVersion: syncLocal.value.projection.devices[syncLocal.value.deviceId]?.version || 0,
        session: sessionWithSnapshots(importedProgress.session, (id) => questionById.get(id)) });
    }
    progress.value = optimisticLearningProgress(syncLocal.value, importedProgress);
    persist(); await syncNow();
  }
  async function prepareGuestImport() {
    if (!syncLocal.value.joined || !editable() || syncing.value || syncPaused.value) return;
    stopSync();
    const owner = accountId.value, epoch = syncEpoch;
    await backupLocal("选择访客记录前的账号本机备份");
    const guest = await createProgressRepository(learningDatabaseName()).loadState();
    if (owner !== accountId.value || epoch !== syncEpoch) return;
    const value = guest.progress ? validateProgress(guest.progress, ids) : emptyProgress();
    progress.value = { ...value, code: progress.value.code };
    syncLocal.value.imported = true; syncLocal.value.importSource = "guest"; persist();
  }
  async function init() {
    if (initializing) return initializing;
    initializing = (async () => {
      await restoreContent().catch(() => {});
      lease =
        typeof window === "undefined"
          ? { writable: true, release() {} }
          : await acquireWriterLease(navigator.locks);
      readOnly.value = !lease.writable;
      if (readOnly.value)
        readonlyReason.value = navigator.locks
          ? "已有窗口正在编辑，请关闭原窗口后刷新。"
          : "当前浏览器不支持安全的多窗口保存，请使用新版 Chrome、Edge 或 Safari。";
      try {
        const stored = await repository.loadState();
        if (stored.sync) {
          try { syncLocal.value = validateLocalSync(stored.sync); }
          catch (error) { unreadableSyncData = stored.sync; unreadableStoredData = stored.progress; recoveryRequired = true; throw error; }
        }
        if (stored.sync && stored.syncRevision !== stored.revision) syncLocal.value.needsReview = true;
        revision = stored.revision;
        let pending: PendingJournal | undefined;
        try {
          pending = readJournal();
        } catch {
          recoveryRequired = true;
          persistError.value =
            "待保存记录无法识别，已停止覆盖。请先导出备份，再导入有效备份恢复。";
        }
        if (pending && pending.revision > stored.revision) {
          progress.value = pending.progress;
          if (pending.sync) syncLocal.value = pending.sync;
          else if (syncLocal.value.joined) syncLocal.value.needsReview = true;
          revision = pending.revision;
          if (!readOnly.value) {
            await repository.save(copy(), pending.revision, JSON.parse(JSON.stringify(syncLocal.value)));
            clearJournal(pending.revision);
            storageNotice.value = "已恢复上次关闭页面前的最新学习记录。";
          }
        } else if (stored.progress) {
          try {
            progress.value = validateProgress(stored.progress, acceptedIds());
            if (pending && !readOnly.value) clearJournal(stored.revision);
          } catch {
            unreadableStoredData = stored.progress;
            recoveryRequired = true;
            persistError.value =
              "本机记录格式无法识别，已停止覆盖。请先导出备份，再导入有效备份恢复。当前输入仍可随备份导出。";
          }
        } else {
          progress.value = emptyProgress();
          if (!readOnly.value && !recoveryRequired)
            await repository.save(copy(), nextRevision(), JSON.parse(JSON.stringify(syncLocal.value)));
        }
      } catch (error) {
        if (
          !Object.keys(progress.value.records).length &&
          !progress.value.session
        ) {
          if (!revision) progress.value = emptyProgress();
        }
        report(error);
      } finally {
        localBackups.value = await repository.backups().catch(() => []);
        ready.value = true;
      }
    })();
    return initializing;
  }
  const editable = () => {
    if (switching) { persistError.value = "正在切换账号，请稍后再编辑。"; return false; }
    if (readOnly.value) {
      persistError.value = readonlyReason.value;
      return false;
    }
    if (importing) {
      persistError.value = "正在导入备份，请稍后再编辑。";
      return false;
    }
    return true;
  };
  function grade(id: string, value: Grade, correct?: boolean) {
    if (!editable()) return;
    const now = new Date(),
      before = ensureRecord(id);
    progress.value.records[id] = reviewRecord(before, value, now, correct);
    const day = syncLocal.value.joined ? shanghaiDayKey(now) : localDateKey(now);
    progress.value.activity[day] = (progress.value.activity[day] || 0) + 1;
    progress.value.xp +=
      correct === false || value === "again" ? 2 : value === "easy" ? 15 : 10;
    const operation = newOperation();
    queue({ ...operation, type: "attempt", attemptId: operation.opId, questionId: id,
      questionVersion: versionOf(id), grade: value, correct, occurredAt: now.toISOString() });
    persist();
  }
  function setNote(id: string, text: string) {
    if (!editable()) return;
    ensureRecord(id).note = text;
    queueField("note", id, text);
    persist();
  }
  function setDraft(id: string, text: string) {
    if (!editable()) return;
    ensureRecord(id).draft = text;
    queueField("draft", id, text);
    persist();
  }
  function toggleBookmark(id: string) {
    if (!editable()) return;
    const r = ensureRecord(id);
    r.bookmarked = !r.bookmarked;
    queueField("bookmark", id, r.bookmarked);
    persist();
  }
  function saveSession(session: StudySession | null) {
    if (!editable()) return;
    if (session) {
      const candidate = sessionWithSnapshots(session, (id) => questionById.get(id) || syncLocal.value.projection.questionSnapshots[id]);
      if (candidate.questionIds.some((id) => !ids.has(id) && !candidate.questionSnapshots?.[id]))
        throw new Error("练习包含无效题目");
      if (candidate.completedAt) {
        const index = progress.value.history.findIndex(
          (s) => s.id === candidate.id,
        );
        if (index === -1) progress.value.history.unshift(candidate);
        else progress.value.history[index] = candidate;
        const prior = syncLocal.value.projection.progress.history.find((item) => item.id === candidate.id);
        if ((!prior || JSON.stringify(prior) !== JSON.stringify(candidate)) && !syncLocal.value.outbox.some((item) =>
          item.operation.type === "session.complete" && item.operation.session.id === candidate.id && JSON.stringify(item.operation.session) === JSON.stringify(candidate)))
          queue({ ...newOperation(), type: "session.complete", session: candidate });
      }
      progress.value.session = candidate;
    } else progress.value.session = null;
    if (!session?.completedAt) queue({ ...newOperation(), type: "session.save", session: progress.value.session,
      baseVersion: syncLocal.value.projection.devices[syncLocal.value.deviceId]?.version || 0 });
    persist();
  }
  function setEvidence(id: string, text: string) {
    if (!editable()) return;
    if (!["__proto__", "constructor", "prototype"].includes(id)) {
      progress.value.evidence[id] = text;
      queueField("evidence", id, text);
      persist();
    }
  }
  function saveCode(id: string, text: string) {
    if (!editable()) return;
    if (!["__proto__", "constructor", "prototype"].includes(id)) {
      progress.value.code[id] = text;
      persist();
    }
  }
  function setGoal(goal: number) {
    if (!editable()) return;
    if (!Number.isInteger(goal) || goal < 1 || goal > 100)
      throw new Error("每日目标须在 1～100 题之间");
    progress.value.dailyGoal = goal;
    queueField("goal", "dailyGoal", goal);
    persist();
  }
  async function exportData() {
    const owner = accountId.value, target = repository;
    const data = JSON.stringify(
      {
        app: "interview-workbench",
        exportVersion: 2,
        personalQuestions: [...questionById.values()].filter(
          (q) => q.origin === "ai-private",
        ),
        exportedAt: new Date().toISOString(),
        progress: copy(),
        sync: JSON.parse(JSON.stringify(syncLocal.value)),
        ...(unreadableStoredData !== undefined ? { unreadableStoredData } : {}),
        ...(unreadableSyncData !== undefined ? { unreadableSyncData } : {}),
        ...(unreadableJournal ? { unreadableJournal } : {}),
      },
      null,
      2,
    );
    await target.flush().catch(() => {});
    if (owner !== accountId.value) throw new Error("账号已切换，请重新导出当前账号的备份。");
    return data;
  }
  async function importData(text: string) {
    if (text.length > 12_000_000)
      throw new Error("备份文件过大，请使用应用导出的 JSON 文件");
    const payload = JSON.parse(text);
    const importIds = new Set(ids);
    if (Array.isArray(payload.personalQuestions)) {
      validateBank({
        schemaVersion: 1,
        questions: payload.personalQuestions,
        topics: [],
        groups: [],
        chains: [],
      });
      for (const q of payload.personalQuestions) importIds.add(q.id);
    }
    const validated = parseBackup(text, importIds);
    if (!editable())
      throw new Error(readOnly.value ? readonlyReason.value : "正在导入备份");
    importing = true;
    stopSync();
    const owner = accountId.value, epoch = syncEpoch, target = repository;
    const valid = () => owner === accountId.value && epoch === syncEpoch && target === repository;
    try {
      await backupLocal("导入备份前的本机记录");
      if (!valid()) return;
      const current = nextRevision();
      if (Array.isArray(payload.personalQuestions)) {
        const questions = payload.personalQuestions.map((q: any) => ({
          ...q,
          origin: "ai-private",
        }));
        const { cachePersonal } =
          await import("../infrastructure/content-repository");
        await cachePersonal(questions);
        if (!valid()) return;
      }
      if (syncLocal.value.joined) { syncLocal.value.imported = true; syncLocal.value.importSource = "backup"; }
      await target.save(validated.progress, current, JSON.parse(JSON.stringify(syncLocal.value)));
      if (!valid()) return;
      if (Array.isArray(payload.personalQuestions))
        addPersonal(
          payload.personalQuestions.map((q: any) => ({
            ...q,
            origin: "ai-private",
          })),
        );
      progress.value = validated.progress;
      recoveryRequired = false;
      unreadableStoredData = undefined;
      unreadableSyncData = undefined;
      unreadableJournal = undefined;
      try {
        localStorage.removeItem(pendingJournalKey);
      } catch {
        /* IDB revision protects against stale recovery. */
      }
      persistError.value = "";
      storageNotice.value = syncLocal.value.joined ? "备份已替换本机记录。账号记录尚未修改，请选择是否提交可合并内容。" : "备份已导入，学习记录已恢复。";
    } catch (error) {
      if (valid()) report(error);
      throw error;
    } finally {
      if (valid()) importing = false;
    }
  }
  async function switchAccount(next: string) {
    if (accountId.value === next) return;
    const switchVersion = ++accountSwitchVersion;
    switching = true;
    const nextRepo = createProgressRepository(learningDatabaseName(next));
    let rawProgress: unknown, rawSync: unknown;
    try {
      stopSync(); syncAvailable.value = false; syncStatus.value = undefined; importing = false;
      syncCursorInvalid.value = false;
      syncError.value = syncNotice.value = "";
      await repository.flush();
      if (switchVersion !== accountSwitchVersion) return;
      const { cachedContent } = await import("../infrastructure/content-repository");
      const cached = await cachedContent(next || "guest");
      if (switchVersion !== accountSwitchVersion) return;
      if (cached.personal) addPersonal(cached.personal);
      const state = await nextRepo.loadState();
      if (switchVersion !== accountSwitchVersion) return;
      rawProgress = state.progress; rawSync = state.sync;
      const nextSync = state.sync ? validateLocalSync(state.sync) : emptyLearningSync(syncLocal.value.deviceId);
      if (state.sync && state.syncRevision !== state.revision) nextSync.needsReview = true;
      const key = next ? `${PENDING_JOURNAL_KEY}:${next}` : PENDING_JOURNAL_KEY;
      const pending = readJournal(key, nextSync);
      if (pending?.sync) Object.assign(nextSync, pending.sync);
      else if (pending && nextSync.joined) nextSync.needsReview = true;
      const nextProgress = pending && pending.revision > state.revision ? pending.progress :
        state.progress ? validateProgress(state.progress, acceptedIds(nextSync)) : emptyProgress();
      repository = nextRepo; pendingJournalKey = key;
      revision = Math.max(state.revision, pending?.revision || 0);
      unreadableStoredData = unreadableSyncData = undefined; unreadableJournal = undefined;
      recoveryRequired = false; persistError.value = ""; accountId.value = next;
      syncLocal.value = nextSync; progress.value = nextProgress;
      const backups = await nextRepo.backups();
      if (switchVersion !== accountSwitchVersion) return;
      localBackups.value = backups;
      if (next) localStorage.setItem("zhixu-active-account", next); else localStorage.removeItem("zhixu-active-account");
      if (pending && !readOnly.value) {
        await nextRepo.save(copy(), revision, JSON.parse(JSON.stringify(syncLocal.value)));
        if (switchVersion === accountSwitchVersion) clearJournal(revision);
      }
    } catch (error) {
      if (switchVersion !== accountSwitchVersion) return;
      // A damaged target account must never leave the previous account visible.
      repository = nextRepo; pendingJournalKey = next ? `${PENDING_JOURNAL_KEY}:${next}` : PENDING_JOURNAL_KEY;
      accountId.value = next; progress.value = emptyProgress(); localBackups.value = [];
      syncLocal.value = emptyLearningSync(syncLocal.value.deviceId); recoveryRequired = true;
      unreadableStoredData = rawProgress; unreadableSyncData = rawSync; report(error);
      throw error;
    } finally { if (switchVersion === accountSwitchVersion) switching = false; }
  }
  return {
    accountId,
    syncLocal,
    syncAvailable,
    syncCursorInvalid,
    syncStatus,
    syncPaused,
    syncIssues,
    pendingSyncCount,
    syncing,
    syncError,
    syncNotice,
    online,
    saving,
    localBackups,
    configureSync,
    refreshSyncStatus,
    syncNow,
    rebuildFromAccount,
    enrollSync,
    cancelBaselineUpload,
    resolveSyncIssue,
    retryRejected,
    resumeDeviceSession,
    backupLocal,
    finishLocalImport,
    prepareGuestImport,
    switchAccount,
    progress,
    records,
    ready,
    persistError,
    storageNotice,
    readOnly,
    readonlyReason,
    stats,
    init,
    getRecord,
    grade,
    setNote,
    setDraft,
    toggleBookmark,
    saveSession,
    setEvidence,
    saveCode,
    setGoal,
    exportData,
    importData,
  };
});
