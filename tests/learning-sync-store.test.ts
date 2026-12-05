import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { emptyProgress, emptyRecord } from "../src/domain/progress";
import { emptyLearningSync } from "../src/domain/learning-sync";
import { createProgressRepository } from "../src/infrastructure/progress-repository";
import { learningDatabaseName, PENDING_JOURNAL_KEY } from "../src/infrastructure/learning-storage";
import type { LearningEvent, LearningOperation, LearningSyncStatus } from "../packages/contracts/learning-sync";
const fixture = vi.hoisted(() => ({ api: vi.fn() }));
const q = { id: "q", version: 1, kind: "oral", prompt: "足够明确的测试题目", explanation: "测试题目的完整说明" };
vi.mock("../src/infrastructure/ai-client", () => ({ api: fixture.api }));
vi.mock("../src/data/content", () => ({
  knownQuestionIds: new Set(["q"]), questionById: new Map([["q", { id: "q", version: 1, kind: "oral", prompt: "足够明确的测试题目", explanation: "测试题目的完整说明" }]]),
  restoreContent: vi.fn(async () => {}), addPersonal: vi.fn(), validateBank: vi.fn(),
}));
vi.mock("../src/infrastructure/content-repository", () => ({ cachedContent: vi.fn(async () => ({})), cachePersonal: vi.fn() }));
import { useLearningStore } from "../src/stores/learning";
const stores: ReturnType<typeof useLearningStore>[] = [];
function newStore() { setActivePinia(createPinia()); const store = useLearningStore(); stores.push(store); return store; }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function service() {
  const events: LearningEvent[] = [], accepted = new Map<string, LearningEvent>(), chunks = new Map<number, string>();
  let baselineVersion = 0, count = 0, serverProgress = emptyProgress(), failAfterWrite = false, rejectField = false;
  const status = (): LearningSyncStatus => ({ enabled: true, baselineVersion, baselineFingerprint: baselineVersion ? "fingerprint" : null,
    serverSeq: String(events.length), enrolled: !!baselineVersion, dayRule: "Asia/Shanghai", maxOperations: 50, maxRequestBytes: 1048576, baselineChunkBytes: 262144 });
  const emit = (patch: any, opId: string, type: string, deviceId: string): LearningEvent => {
    const event: LearningEvent = { serverSeq: String(events.length + 1), opId, status: "accepted", acceptedAt: "2026-12-05T00:00:00Z", deviceId, type, entityId: "q", patch: clone(patch) };
    events.push(event); accepted.set(opId, event); return event;
  };
  fixture.api.mockImplementation(async (path: string, options: any = {}) => {
    const body = options.body;
    if (path.startsWith("/learning/status")) return status();
    if (path === "/learning/enroll") return status();
    if (path === "/learning/baseline") {
      if (body.choice === "empty" && !baselineVersion) { baselineVersion = 1; emit({ baseline: serverProgress, questionSnapshots: { q } }, "baseline", "baseline", body.deviceId); }
      return { uploadId: "upload", status: body.choice === "empty" ? "completed" : "uploading", baselineVersion, nextMissingChunk: 0, receivedBytes: 0, chunkCount: body.chunkCount || 0 };
    }
    if (/\/chunks\//.test(path)) { chunks.set(Number(path.split("/").at(-1)), body.text); return {}; }
    if (path.endsWith("/complete")) {
      serverProgress = { ...JSON.parse([...chunks].sort((a, b) => a[0] - b[0]).map((item) => item[1]).join("")).progress, code: {} };
      baselineVersion = 1; emit({ baseline: serverProgress, questionSnapshots: { q }, fieldVersions: { "note:q": 1, "goal:dailyGoal": 1 } }, "baseline", "baseline", body.deviceId);
      return { uploadId: "upload", status: "completed", baselineVersion: 1, nextMissingChunk: null, receivedBytes: 0, chunkCount: chunks.size };
    }
    if (path === "/learning/sync") {
      const acknowledgements: LearningEvent[] = [];
      for (const operation of body.operations as LearningOperation[]) {
        let event = accepted.get(operation.opId);
        if (!event) {
          if (operation.type === "attempt") {
            count++; serverProgress.xp += 10;
            serverProgress.records.q = { ...emptyRecord(), status: "mastered", attempts: count, correct: count };
            serverProgress.activity["2026-12-05"] = count;
            event = emit({ records: { q: serverProgress.records.q }, xp: serverProgress.xp, activity: serverProgress.activity }, operation.opId, operation.type, operation.deviceId);
          } else if (operation.type === "field.set") {
            if (rejectField) {
              rejectField = false; event = emit({}, operation.opId, operation.type, operation.deviceId);
              event.status = "rejected"; event.code = "QUESTION_UNAVAILABLE"; event.message = "请恢复题库后重试";
              acknowledgements.push(event); continue;
            }
            const patch: any = {};
            if (operation.field === "note") { (serverProgress.records.q ??= emptyRecord()).note = String(operation.value); patch.records = { q: serverProgress.records.q }; }
            if (operation.field === "goal") { serverProgress.dailyGoal = Number(operation.value); patch.dailyGoal = serverProgress.dailyGoal; }
            patch.fieldVersions = { [operation.field + ":" + operation.entityId]: 2 };
            event = emit(patch, operation.opId, operation.type, operation.deviceId);
          } else event = emit({}, operation.opId, operation.type, operation.deviceId);
        }
        acknowledgements.push(event);
      }
      if (failAfterWrite) { failAfterWrite = false; throw new Error("synthetic response lost"); }
      const after = BigInt(body.afterSeq || "0");
      return clone({ acknowledgements, events: events.filter((event) => BigInt(event.serverSeq) > after), upperSeq: String(events.length), lastSeq: String(events.length), nextCursor: null, hasMore: false, baselineVersion, dayRule: "Asia/Shanghai" });
    }
    throw new Error("Unexpected API " + path);
  });
  return { events, get count() { return count; }, loseNextResponse() { failAfterWrite = true; }, rejectNextField() { rejectField = true; } };
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); vi.stubGlobal("indexedDB", new IDBFactory()); fixture.api.mockReset();
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { get length() { return values.size; }, key: (index: number) => [...values.keys()][index] || null,
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, String(value)); }, removeItem: (key: string) => values.delete(key) });
});
afterEach(() => { for (const store of stores.splice(0)) store.$dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("account learning sync integration", () => {
  it("does not upload guest or old account aggregates until an explicit baseline choice", async () => {
    service(); const store = newStore(); await store.init(); store.grade("q", "good");
    await store.exportData(); await store.switchAccount("owner");
    await store.configureSync("owner", false);
    expect(fixture.api).not.toHaveBeenCalled();
    await store.configureSync("owner", true);
    expect(fixture.api.mock.calls.map(([path]) => path)).toEqual([expect.stringContaining("/learning/status")]);
    expect(store.progress.xp).toBe(0);
    await store.enrollSync("empty");
    expect(store.syncLocal.joined).toBe(true); expect(store.localBackups.length).toBeGreaterThan(0);
    expect(store.progress.xp).toBe(0);
    expect((await createProgressRepository(learningDatabaseName()).loadState()).progress).toMatchObject({ xp: 10 });
  });
  it("replays a lost acknowledgement with the original operation id after reload, without duplicate XP", async () => {
    const server = service(); let store = newStore(); await store.init(); await store.switchAccount("owner");
    await store.configureSync("owner", true); await store.enrollSync("empty");
    store.grade("q", "good"); const opId = store.syncLocal.outbox[0].operation.opId;
    server.loseNextResponse(); await store.syncNow();
    expect(store.syncError).toContain("response lost"); expect(store.syncLocal.outbox[0].attempted).toBe(true);
    expect(store.progress.xp).toBe(10); store.$dispose();
    store = newStore(); await store.init();
    expect(store.syncLocal.outbox[0].operation.opId).toBe(opId);
    await store.configureSync("owner", true);
    expect(server.count).toBe(1); expect(store.progress.xp).toBe(10); expect(store.pendingSyncCount).toBe(0);
  });
  it("recovers matching progress and outbox together from the crash journal", async () => {
    const local = emptyLearningSync("device"); local.joined = true;
    local.outbox.push({ attempted: false, operation: { type: "attempt", opId: "journal-attempt", attemptId: "journal-attempt", deviceId: "device", questionId: "q", questionVersion: 1, grade: "good" } });
    const progress = emptyProgress(); progress.xp = 10;
    localStorage.setItem("zhixu-active-account", "owner");
    localStorage.setItem(PENDING_JOURNAL_KEY + ":owner", JSON.stringify({ version: 1, revision: 99, progress, sync: local }));
    const store = newStore(); await store.init();
    expect(store.progress.xp).toBe(10); expect(store.pendingSyncCount).toBe(1);
    const stored = await createProgressRepository(learningDatabaseName("owner")).loadState();
    expect(stored.syncRevision).toBe(stored.revision);
    expect((stored.sync as any).outbox[0].operation.opId).toBe("journal-attempt");
  });
  it("retains a local replacement without changing the account until a second explicit submit", async () => {
    service(); const store = newStore(); await store.init(); await store.switchAccount("owner");
    await store.configureSync("owner", true); await store.enrollSync("empty");
    const imported = emptyProgress(); imported.xp = 900; imported.records.q = { ...emptyRecord(), note: "导入的新笔记" };
    const writes = fixture.api.mock.calls.length;
    await store.importData(JSON.stringify({ app: "interview-workbench", exportVersion: 2, progress: imported }));
    expect(store.syncPaused).toBe(true); expect(store.progress.xp).toBe(900);
    expect(fixture.api.mock.calls.length).toBe(writes);
    await store.finishLocalImport(true);
    expect(store.syncPaused).toBe(false); expect(store.progress.xp).toBe(0);
    expect(store.progress.records.q.note).toBe("导入的新笔记");
    const submitted = fixture.api.mock.calls.filter(([path]) => path === "/learning/sync").flatMap(([, options]) => options.body.operations);
    expect(submitted.some((op: LearningOperation) => op.type === "attempt")).toBe(false);
    expect(submitted.find((op: LearningOperation) => op.type === "field.set")).toMatchObject({ source: "backup", confirmedImport: true });
  });
  it("ignores a late sync result after account switching and preserves the first account outbox", async () => {
    service(); const store = newStore(); await store.init(); await store.switchAccount("owner-a");
    await store.configureSync("owner-a", true); await store.enrollSync("empty");
    const original = fixture.api.getMockImplementation()!;
    let release!: () => void; const held = new Promise<void>((done) => { release = done; });
    fixture.api.mockImplementation(async (path, options) => { const result = await original(path, options); if (path === "/learning/sync") await held; return result; });
    store.grade("q", "good"); const pending = store.syncNow();
    await vi.waitFor(() => expect(fixture.api.mock.calls.at(-1)?.[0]).toBe("/learning/sync"));
    await store.switchAccount("owner-b");
    release(); await pending;
    expect(store.accountId).toBe("owner-b"); expect(store.progress.xp).toBe(0); expect(store.pendingSyncCount).toBe(0);
    const previous = await createProgressRepository(learningDatabaseName("owner-a")).loadState();
    expect((previous.sync as any).outbox).toHaveLength(1);
  });
  it("keeps rejected text visible and only retries with a fresh request after explicit correction", async () => {
    const server = service(), store = newStore(); await store.init(); await store.switchAccount("owner");
    await store.configureSync("owner", true); await store.enrollSync("empty");
    server.rejectNextField(); store.setNote("q", "尚未提交的笔记");
    const rejectedId = store.syncLocal.outbox[0].operation.opId;
    await store.syncNow();
    expect(store.syncIssues).toHaveLength(1); expect(store.progress.records.q.note).toBe("尚未提交的笔记");
    const calls = fixture.api.mock.calls.length;
    await store.syncNow();
    expect(fixture.api.mock.calls.slice(calls).flatMap(([, options]) => options.body?.operations || [])).toEqual([]);
    await store.retryRejected(store.syncIssues[0], "修正后重新提交");
    expect(store.syncIssues).toHaveLength(0); expect(store.progress.records.q.note).toBe("修正后重新提交");
    const retried = fixture.api.mock.calls.filter(([path]) => path === "/learning/sync").at(-1)![1].body.operations[0];
    expect(retried.opId).not.toBe(rejectedId); expect(retried.resolvesOpId).toBeUndefined();
  });
  it("pauses a joined device after an older client changed only the aggregate snapshot", async () => {
    service(); const local = emptyLearningSync("device"); local.joined = true;
    const repository = createProgressRepository(learningDatabaseName("owner"));
    await repository.save(emptyProgress(), 1, local);
    const next = emptyProgress(); next.xp = 999; await repository.save(next, 2);
    localStorage.setItem("zhixu-active-account", "owner");
    const store = newStore(); await store.init(); await store.configureSync("owner", true);
    expect(store.syncPaused).toBe(true); expect(store.progress.xp).toBe(999);
    expect(fixture.api.mock.calls.some(([path]) => path === "/learning/sync")).toBe(false);
  });
  it("does not expose the old account when the target account's sync data is damaged", async () => {
    const store = newStore(); await store.init(); await store.switchAccount("owner-a");
    store.setNote("q", "甲账号私有笔记"); await store.exportData();
    await createProgressRepository(learningDatabaseName("owner-b")).save(emptyProgress(), 1, { version: 99 });
    await expect(store.switchAccount("owner-b")).rejects.toThrow("同步队列");
    expect(store.accountId).toBe("owner-b"); expect(store.progress.records.q).toBeUndefined();
    expect(JSON.parse(await store.exportData()).unreadableSyncData).toEqual({ version: 99 });
  });
  it("requires explicit recovery, pulls from zero before replaying the unchanged queued request", async () => {
    service(); const store = newStore(); await store.init(); await store.switchAccount("owner");
    await store.configureSync("owner", true); await store.enrollSync("empty");
    store.setGoal(20); const queued = clone(store.syncLocal.outbox[0].operation);
    const original = fixture.api.getMockImplementation()!; let invalid = true;
    fixture.api.mockImplementation(async (path, options) => {
      if (path === "/learning/sync" && invalid) throw Object.assign(new Error("同步位置超过账号当前记录"), { code: "SYNC_CURSOR_INVALID" });
      return original(path, options);
    });
    await store.syncNow(); expect(store.syncCursorInvalid).toBe(true);
    const requests = fixture.api.mock.calls.length;
    await store.syncNow(); expect(fixture.api).toHaveBeenCalledTimes(requests);
    invalid = false; await store.rebuildFromAccount();
    const retried = fixture.api.mock.calls.slice(requests).filter(([path]) => path === "/learning/sync");
    expect(retried[0][1].body).toMatchObject({ operations: [], afterSeq: "0" });
    expect(retried[1][1].body.operations).toEqual([queued]);
    expect(store.pendingSyncCount).toBe(0); expect(store.progress.dailyGoal).toBe(20);
    expect(store.localBackups.at(-1)?.label).toContain("重新拉取");
  });
});
