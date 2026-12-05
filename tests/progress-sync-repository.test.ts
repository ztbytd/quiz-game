import "fake-indexeddb/auto";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { openDB } from "idb";
import { createProgressRepository } from "../src/infrastructure/progress-repository";
import { emptyProgress } from "../src/domain/progress";
beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe("progress and durable sync journal", () => {
  it("commits local progress, outbox and matching revision together and rejects stale saves", async () => {
    const repository = createProgressRepository("sync-atomic");
    const progress = emptyProgress(); progress.xp = 10;
    const sync = { outbox: [{ opId: "one" }] };
    await repository.save(progress, 2, sync);
    progress.xp = 99; sync.outbox.length = 0;
    await repository.save(emptyProgress(), 1, { outbox: [] });
    const stored = await repository.loadState();
    expect(stored).toMatchObject({ progress: { xp: 10 }, revision: 2, syncRevision: 2, sync: { outbox: [{ opId: "one" }] } });
  });
  it("aborts a partial transaction when outbox persistence fails", async () => {
    const repository = createProgressRepository("sync-failure");
    await repository.save(emptyProgress(), 1, { outbox: [] });
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (key === "sync") throw new DOMException("synthetic quota failure", "QuotaExceededError");
      return put.call(this, value, key);
    });
    const next = emptyProgress(); next.xp = 15;
    await expect(repository.save(next, 2, { outbox: [{ opId: "attempt" }] })).rejects.toThrow("quota");
    expect(await repository.loadState()).toMatchObject({ progress: { xp: 0 }, revision: 1, syncRevision: 1, sync: { outbox: [] } });
  });
  it("preserves old storage and exposes a revision mismatch after an older client writes", async () => {
    const repository = createProgressRepository("sync-old-pwa");
    await repository.save(emptyProgress(), 1, { joined: true, outbox: [] });
    const legacy = await openDB("sync-old-pwa");
    const next = emptyProgress(); next.xp = 20;
    const tx = legacy.transaction("state", "readwrite");
    await tx.store.put(next, "progress"); await tx.store.put(2, "revision"); await tx.done;
    expect(await repository.loadState()).toMatchObject({ progress: { xp: 20 }, revision: 2, syncRevision: 1 });
    legacy.close();
  });
  it("stores a recoverable backup before an account baseline is chosen", async () => {
    const repository = createProgressRepository("sync-backup");
    expect(await repository.backups()).toEqual([]);
    const backup = await repository.backup('{"xp":150}', "接入前本机备份");
    expect(await createProgressRepository("sync-backup").backups()).toEqual([backup]);
    expect((await repository.loadState()).progress).toBeUndefined();
  });
});
