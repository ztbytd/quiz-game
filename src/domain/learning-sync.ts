import type { ProgressSnapshot, StudySession } from "./types";
import { emptyProgress, emptyRecord, reviewRecord } from "./progress";
import { learningFieldKey, type LearningOperation, type LearningPatch, type LearningAcknowledgement,
  type LearningDeviceSession, type LearningSyncResult } from "../../packages/contracts/learning-sync";

export interface PendingLearningOperation { operation: LearningOperation; attempted: boolean }
export interface LearningSyncIssue { acknowledgement: LearningAcknowledgement; operation: LearningOperation }
export interface LearningProjection {
  progress: ProgressSnapshot; fieldVersions: Record<string, number>;
  devices: Record<string, LearningDeviceSession>; questionSnapshots: Record<string, any>;
}
export interface LearningPullStage {
  projection: LearningProjection; issues: LearningSyncIssue[]; acknowledgements: LearningAcknowledgement[];
  cursor: string; lastSeq: string; upperSeq: string;
}
export interface LearningSyncLocal {
  version: 1; deviceId: string; joined: boolean; baselineVersion: number; serverSeq: string;
  projection: LearningProjection; outbox: PendingLearningOperation[]; issues: LearningSyncIssue[];
  staging?: LearningPullStage; needsReview?: boolean; imported?: boolean; importSource?: "guest" | "backup"; rebuilding?: boolean;
  baselineAttempt?: { opId: string; choice: "local" | "empty"; source: "account" | "guest";
    fingerprint: string; payload: string; uploadId?: string; nextChunk?: number };
}
export class LearningOperationTooLarge extends Error {
  constructor(public opId: string) { super("单条学习记录超过同步请求上限，请缩小内容后重新提交，或导出备份保留。"); }
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
export function emptyLearningSync(deviceId: string): LearningSyncLocal {
  return { version: 1, deviceId, joined: false, baselineVersion: 0, serverSeq: "0",
    projection: { progress: emptyProgress(), fieldVersions: {}, devices: {}, questionSnapshots: {} }, outbox: [], issues: [] };
}
export function shanghaiDayKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  return ["year", "month", "day"].map((part) => parts.find((item) => item.type === part)!.value).join("-");
}
export function operationEntity(operation: LearningOperation) {
  if (operation.type === "field.set") return learningFieldKey(operation.field, operation.entityId);
  if (["session.save", "session.resume"].includes(operation.type)) return "session:" + operation.deviceId;
  if (operation.type === "session.complete") return "session:" + operation.deviceId;
  return "";
}
export function enqueueLearningOperation(local: LearningSyncLocal, operation: LearningOperation) {
  const entity = operationEntity(operation);
  const issue = entity && local.issues.find((item) => operationEntity(item.operation) === entity);
  if (issue) { issue.operation = { ...clone(operation), opId: issue.acknowledgement.opId }; return; }
  const existing = entity && [...local.outbox].reverse().find((item) => operationEntity(item.operation) === entity);
  if (existing && !existing.attempted && existing.operation.type !== "session.complete") {
    // A request is immutable as soon as it may have reached the server.
    existing.operation = { ...clone(operation), opId: existing.operation.opId };
  } else local.outbox.push({ operation: clone(operation), attempted: false });
}
export function selectLearningBatch(local: LearningSyncLocal, maxBytes = 900000) {
  const entities = new Set<string>(), selected: PendingLearningOperation[] = [];
  let size = 0;
  for (const entry of local.outbox) {
    const entity = operationEntity(entry.operation);
    if (entity && entities.has(entity)) continue;
    if (entity && local.issues.some((issue) => operationEntity(issue.operation) === entity)) continue;
    const operation = entry.operation;
    if (!entry.attempted && operation.type === "field.set")
      operation.baseVersion = local.projection.fieldVersions[entity] || 0;
    if (!entry.attempted && (operation.type === "session.save" || operation.type === "session.resume"))
      operation.baseVersion = local.projection.devices[operation.deviceId]?.version || 0;
    const bytes = new TextEncoder().encode(JSON.stringify(operation)).length;
    if (!selected.length && bytes > maxBytes) throw new LearningOperationTooLarge(operation.opId);
    if (selected.length >= 50 || size + bytes > maxBytes) break;
    size += bytes; selected.push(entry);
    if (entity) entities.add(entity);
  }
  return selected;
}
export function applyLearningPatch(projection: LearningProjection, patch: LearningPatch) {
  if (patch.baseline) {
    projection.progress = { ...clone(patch.baseline), code: {}, session: null };
    projection.fieldVersions = {}; projection.devices = {}; projection.questionSnapshots = {};
  }
  Object.assign(projection.progress.records, clone(patch.records || {}));
  Object.assign(projection.progress.evidence, patch.evidence || {});
  Object.assign(projection.progress.activity, patch.activity || {});
  if (patch.xp !== undefined) projection.progress.xp = patch.xp;
  if (patch.dailyGoal !== undefined) projection.progress.dailyGoal = patch.dailyGoal;
  Object.assign(projection.fieldVersions, patch.fieldVersions || {});
  Object.assign(projection.questionSnapshots, clone(patch.questionSnapshots || {}));
  for (const device of patch.deviceSessions || []) projection.devices[device.deviceId] = clone(device);
  for (const session of patch.history || []) {
    const index = projection.progress.history.findIndex((item) => item.id === session.id);
    if (index < 0) projection.progress.history.push(clone(session));
    else projection.progress.history[index] = clone(session);
  }
  for (const session of [...projection.progress.history, ...Object.values(projection.devices).flatMap((device) => device.session ? [device.session] : [])])
    Object.assign(projection.questionSnapshots, clone(session.questionSnapshots || {}));
  projection.progress.history.sort((a, b) => (b.completedAt || "").localeCompare(a.completedAt || ""));
}
export function optimisticLearningProgress(local: LearningSyncLocal, previous: ProgressSnapshot): ProgressSnapshot {
  const progress = clone(local.projection.progress);
  progress.code = clone(previous.code);
  // Receiving another device's queue never replaces the active local practice.
  progress.session = clone(previous.session);
  const apply = (operation: LearningOperation) => {
    if (operation.type === "attempt") {
      const at = new Date(operation.occurredAt || Date.now());
      progress.records[operation.questionId] = reviewRecord(progress.records[operation.questionId] || emptyRecord(), operation.grade, at, operation.correct);
      const day = shanghaiDayKey(at);
      progress.activity[day] = (progress.activity[day] || 0) + 1;
      progress.xp += operation.correct === false || operation.grade === "again" ? 2 : operation.grade === "easy" ? 15 : 10;
    } else if (operation.type === "field.set") {
      if (operation.field === "goal") progress.dailyGoal = Number(operation.value);
      else if (operation.field === "evidence") progress.evidence[operation.entityId] = String(operation.value);
      else {
        const record = progress.records[operation.entityId] ??= emptyRecord();
        if (operation.field === "bookmark") record.bookmarked = Boolean(operation.value);
        else record[operation.field] = String(operation.value);
      }
    } else if (operation.type === "session.complete") {
      const index = progress.history.findIndex((item) => item.id === operation.session.id);
      if (index < 0) progress.history.unshift(clone(operation.session));
      else progress.history[index] = clone(operation.session);
    } else if (operation.type === "session.save") progress.session = clone(operation.session);
  };
  for (const issue of local.issues) apply(issue.operation);
  for (const item of local.outbox) apply(item.operation);
  return progress;
}
/** Stage every page durably; acknowledge operations only after reaching its fixed upper bound. */
export function applyLearningSyncPage(local: LearningSyncLocal, page: LearningSyncResult) {
  const stage = local.staging || { projection: clone(local.projection), issues: clone(local.issues),
    acknowledgements: [], cursor: "", lastSeq: local.serverSeq, upperSeq: page.upperSeq };
  if (stage.upperSeq !== page.upperSeq) throw new Error("同步分页范围已变化，请重新拉取。");
  const acknowledged = new Map(stage.acknowledgements.map((ack) => [ack.opId, ack]));
  for (const ack of page.acknowledgements) acknowledged.set(ack.opId, clone(ack));
  for (const event of page.events) {
    if (BigInt(event.serverSeq) <= BigInt(stage.lastSeq)) continue;
    if (BigInt(event.serverSeq) > BigInt(stage.upperSeq)) throw new Error("同步响应超出当前分页范围。");
    if (local.outbox.some((item) => item.operation.opId === event.opId)) acknowledged.set(event.opId, clone(event));
    if (event.patch) {
      applyLearningPatch(stage.projection, event.patch);
      const resolved = new Set(event.patch.resolvedConflictIds || []);
      stage.issues = stage.issues.filter((issue) => !resolved.has(issue.acknowledgement.opId));
    }
    if (event.status !== "accepted") {
      const operation = local.outbox.find((item) => item.operation.opId === event.opId)?.operation || event.conflict?.incoming;
      if (operation?.opId && !stage.issues.some((issue) => issue.acknowledgement.opId === event.opId))
        stage.issues.push({ operation: clone(operation), acknowledgement: clone(event) });
    }
    stage.lastSeq = event.serverSeq;
  }
  stage.acknowledgements = [...acknowledged.values()];
  if (page.hasMore) {
    if (!page.nextCursor) throw new Error("同步分页游标缺失。");
    stage.cursor = page.nextCursor; local.staging = stage; return false;
  }
  const acknowledgedIds = new Set(stage.acknowledgements.filter((ack) => BigInt(ack.serverSeq) <= BigInt(page.upperSeq)).map((ack) => ack.opId));
  local.outbox = local.outbox.filter((item) => !acknowledgedIds.has(item.operation.opId));
  // A later edit behind a conflicted request becomes the local side of that conflict.
  for (const issue of stage.issues) {
    const entity = operationEntity(issue.operation);
    const later = entity && local.outbox.filter((item) => !item.attempted && operationEntity(item.operation) === entity);
    if (later && later.length) {
      issue.operation = { ...clone(later.at(-1)!.operation), opId: issue.acknowledgement.opId };
      const removed = new Set(later.map((item) => item.operation.opId));
      local.outbox = local.outbox.filter((item) => !removed.has(item.operation.opId));
    }
  }
  local.projection = stage.projection; local.issues = stage.issues;
  local.serverSeq = page.upperSeq; local.baselineVersion = page.baselineVersion;
  local.staging = undefined;
  return true;
}
export function sessionWithSnapshots(session: StudySession, find: (id: string) => any): StudySession {
  const result = clone(session);
  result.questionSnapshots ??= {};
  for (const id of result.questionIds) {
    if (!result.questionSnapshots[id]) {
      const question = find(id);
      if (!question) throw new Error("练习缺少题目快照，请先恢复题库。");
      result.questionSnapshots[id] = clone(question);
    }
  }
  return result;
}
export function baselineChunks(text: string, size = 64000) {
  const chunks: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + size, text.length);
    const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
    chunks.push(text.slice(start, end)); start = end;
  }
  return chunks.length ? chunks : [""];
}
