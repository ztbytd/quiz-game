import { describe, expect, it } from "vitest";
import { applyLearningPatch, applyLearningSyncPage, baselineChunks, emptyLearningSync, enqueueLearningOperation,
  optimisticLearningProgress, selectLearningBatch, shanghaiDayKey } from "../src/domain/learning-sync";
import { emptyProgress, emptyRecord } from "../src/domain/progress";
import type { LearningOperation, LearningEvent, LearningSyncResult } from "../packages/contracts/learning-sync";
const field = (id: string, text: string): LearningOperation => ({ opId: id, deviceId: "device", type: "field.set", field: "note", entityId: "q", questionVersion: 1, baseVersion: 0, value: text });
const page = (events: LearningEvent[], patch: Partial<LearningSyncResult> = {}): LearningSyncResult => ({
  acknowledgements: [], events, upperSeq: "2", lastSeq: "2", hasMore: false, nextCursor: null, baselineVersion: 1, dayRule: "Asia/Shanghai", ...patch,
});
describe("durable learning operation projection", () => {
  it("coalesces only never-attempted edits and serializes CAS writes by field", () => {
    const local = emptyLearningSync("device");
    enqueueLearningOperation(local, field("first", "一"));
    enqueueLearningOperation(local, field("second", "二"));
    expect(local.outbox.map((item) => item.operation.opId)).toEqual(["first"]);
    expect((local.outbox[0].operation as any).value).toBe("二");
    local.outbox[0].attempted = true;
    enqueueLearningOperation(local, field("third", "三"));
    local.projection.fieldVersions["note:q"] = 4;
    expect(selectLearningBatch(local).map((item) => item.operation)).toEqual([expect.objectContaining({ opId: "first", value: "二", baseVersion: 0 })]);
    local.outbox.shift();
    expect(selectLearningBatch(local)[0].operation).toMatchObject({ opId: "third", baseVersion: 4 });
  });
  it("stages a stable pull without acknowledging an operation ahead of its event", () => {
    const local = emptyLearningSync("device"); local.joined = true;
    const op: LearningOperation = { opId: "attempt", deviceId: "device", type: "attempt", attemptId: "attempt", questionId: "q", questionVersion: 1, grade: "good", occurredAt: "2026-12-01T10:00:00Z" };
    enqueueLearningOperation(local, op);
    const current = optimisticLearningProgress(local, emptyProgress());
    expect(current.xp).toBe(10);
    const ack = { opId: "attempt", status: "accepted" as const, serverSeq: "2" };
    applyLearningSyncPage(local, page([{ opId: "baseline", status: "accepted", serverSeq: "1", deviceId: "other", type: "baseline", entityId: "owner", acceptedAt: "", patch: { baseline: { ...emptyProgress(), session: null } } }], { acknowledgements: [ack], hasMore: true, nextCursor: "opaque" }));
    expect(local.outbox).toHaveLength(1); expect(local.projection.progress.xp).toBe(0);
    const saved = JSON.parse(JSON.stringify(local));
    applyLearningSyncPage(saved, page([{ ...ack, deviceId: "device", type: "attempt", entityId: "q", acceptedAt: "", patch: { xp: 10, records: { q: { ...emptyRecord(), attempts: 1, correct: 1 } }, activity: { "2026-12-01": 1 } } }]));
    expect(saved.outbox).toHaveLength(0);
    expect(optimisticLearningProgress(saved, current).xp).toBe(10);
    expect(saved.serverSeq).toBe("2"); expect(saved.staging).toBeUndefined();
  });
  it("preserves remote and newest local text on conflict without overwriting account data", () => {
    const local = emptyLearningSync("device"); local.joined = true;
    local.projection.progress.records.q = { ...emptyRecord(), note: "远端内容" };
    local.projection.fieldVersions["note:q"] = 4;
    enqueueLearningOperation(local, field("first", "已发送草稿")); local.outbox[0].attempted = true;
    enqueueLearningOperation(local, field("later", "更新的本地草稿"));
    const event: LearningEvent = { opId: "first", serverSeq: "2", deviceId: "device", type: "field.set", entityId: "q", status: "conflict", acceptedAt: "", conflict: { code: "FIELD_VERSION_CONFLICT", current: { version: 4, value: "远端内容" }, incoming: field("first", "已发送草稿") } };
    applyLearningSyncPage(local, page([event], { acknowledgements: [event] }));
    expect(local.outbox).toHaveLength(0); expect(local.issues).toHaveLength(1);
    expect((local.issues[0].operation as any).value).toBe("更新的本地草稿");
    expect(local.issues[0].acknowledgement.conflict?.current.value).toBe("远端内容");
    enqueueLearningOperation(local, field("edit", "冲突后继续修改"));
    expect(optimisticLearningProgress(local, emptyProgress()).records.q.note).toBe("冲突后继续修改");
    expect(local.projection.progress.records.q.note).toBe("远端内容");
    expect(selectLearningBatch(local)).toEqual([]);
  });
  it("does not replay already-applied server events or add XP from completed sessions", () => {
    const local = emptyLearningSync("device"); local.serverSeq = "2"; local.projection.progress.xp = 10;
    applyLearningSyncPage(local, page([{ opId: "old", status: "accepted", serverSeq: "1", deviceId: "device", type: "attempt", entityId: "q", acceptedAt: "", patch: { xp: 999 } }]));
    expect(local.projection.progress.xp).toBe(10);
    const session = { id: "session", title: "完成", mode: "quiz" as const, questionIds: ["q"], index: 1, startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:01:00Z", answers: {} };
    enqueueLearningOperation(local, { opId: "complete", deviceId: "device", type: "session.complete", session });
    enqueueLearningOperation(local, { opId: "save", deviceId: "device", type: "session.save", baseVersion: 0, session: null });
    expect(selectLearningBatch(local)).toHaveLength(1);
    expect(optimisticLearningProgress(local, emptyProgress()).xp).toBe(10);
    expect(optimisticLearningProgress(local, emptyProgress()).history).toHaveLength(1);
  });
  it("keeps unfinished queues separate and restores archived question snapshots", () => {
    const local = emptyLearningSync("device");
    const remoteSession = { id: "remote", title: "另一设备", mode: "oral" as const, questionIds: ["old"], index: 0, startedAt: "2026-12-01T00:00:00Z", answers: {}, questionSnapshots: { old: { id: "old", version: 1 } } };
    applyLearningPatch(local.projection, { deviceSessions: [{ deviceId: "other", version: 5, session: remoteSession }] });
    const previous = emptyProgress(); previous.code.lru = "本机代码";
    expect(optimisticLearningProgress(local, previous).session).toBeNull();
    expect(optimisticLearningProgress(local, previous).code.lru).toBe("本机代码");
    expect(local.projection.questionSnapshots.old.version).toBe(1);
  });
  it("uses the shared Shanghai day rule and splits baseline chunks without breaking emoji", () => {
    expect(shanghaiDayKey(new Date("2026-12-01T17:00:00Z"))).toBe("2026-12-02");
    const text = "x".repeat(63999) + "😀" + "中".repeat(90000);
    const chunks = baselineChunks(text);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => new TextEncoder().encode(chunk).length <= 262144)).toBe(true);
    expect(chunks.reduce((total, chunk) => total + new TextEncoder().encode(chunk).length, 0)).toBe(new TextEncoder().encode(text).length);
  });
});
