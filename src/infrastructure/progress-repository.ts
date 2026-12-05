import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { ProgressSnapshot } from "@/domain/types";
import { learningDatabaseName } from "./learning-storage";

interface StudyDB extends DBSchema {
  state: { key: string; value: unknown };
}
export interface ProgressRepository {
  load(): Promise<unknown>;
  loadState(): Promise<{ progress: unknown; revision: number; sync?: unknown; syncRevision?: number }>;
  save(progress: ProgressSnapshot, revision?: number, sync?: unknown): Promise<void>;
  backup(data: string, label: string): Promise<LocalLearningBackup>;
  backups(): Promise<LocalLearningBackup[]>;
  flush(): Promise<void>;
}
export interface LocalLearningBackup { id: string; label: string; createdAt: string; data: string }

/** A serialized adapter. Content and domain code do not depend on browser storage. */
export function createProgressRepository(
  name = learningDatabaseName(),
): ProgressRepository {
  let connection: Promise<IDBPDatabase<StudyDB>> | undefined;
  let tail: Promise<void> = Promise.resolve();
  const database = () =>
    (connection ??= openDB<StudyDB>(name, 1, {
      upgrade(db) {
        db.createObjectStore("state");
      },
      terminated() {
        connection = undefined;
      },
    }));
  return {
    async load() {
      await tail.catch(() => {});
      return (await database()).get("state", "progress");
    },
    async loadState() {
      await tail.catch(() => {});
      const tx = (await database()).transaction("state", "readonly");
      const [progress, revision, sync, syncRevision] = await Promise.all([
        tx.store.get("progress"),
        tx.store.get("revision"),
        tx.store.get("sync"),
        tx.store.get("sync-revision"),
      ]);
      await tx.done;
      return {
        progress,
        revision: typeof revision === "number" ? revision : 0,
        sync,
        syncRevision: typeof syncRevision === "number" ? syncRevision : undefined,
      };
    },
    save(progress, revision, sync) {
      const snapshot = structuredClone(progress);
      const syncSnapshot = sync === undefined ? undefined : structuredClone(sync);
      const operation = tail
        .catch(() => {})
        .then(async () => {
          const db = await database(),
            tx = db.transaction("state", "readwrite");
          const previous = await tx.store.get("revision"),
            committed = typeof previous === "number" ? previous : 0;
          if (revision !== undefined && revision < committed) {
            await tx.done;
            return;
          }
          try {
            await tx.store.put(snapshot, "progress");
            await tx.store.put(revision ?? committed + 1, "revision");
            if (syncSnapshot !== undefined) {
              await tx.store.put(syncSnapshot, "sync");
              await tx.store.put(revision ?? committed + 1, "sync-revision");
            }
            await tx.done;
          } catch (error) {
            try { tx.abort(); } catch { /* The failed request may already have aborted. */ }
            await tx.done.catch(() => {});
            throw error;
          }
        });
      tail = operation;
      return operation;
    },
    backup(data, label) {
      const item: LocalLearningBackup = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), data, label };
      const operation = tail.catch(() => {}).then(async () => {
        const tx = (await database()).transaction("state", "readwrite");
        const items = (await tx.store.get("sync-backups") as LocalLearningBackup[] | undefined) || [];
        await tx.store.put([...items, item], "sync-backups");
        await tx.done;
      });
      tail = operation;
      return operation.then(() => item);
    },
    async backups() {
      await tail.catch(() => {});
      return (await (await database()).get("state", "sync-backups") as LocalLearningBackup[] | undefined) || [];
    },
    flush() {
      return tail;
    },
  };
}

export interface WriterLease {
  writable: boolean;
  release(): void;
}
/** Nonblocking exclusive lease. Holding it while editing also protects the shared journal. */
export function acquireWriterLease(
  manager: Pick<LockManager, "request"> | undefined,
): Promise<WriterLease> {
  if (!manager) return Promise.resolve({ writable: false, release() {} });
  return new Promise((resolve) => {
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    try {
      void manager
        .request(
          "interview-workbench-v2-writer",
          { ifAvailable: true },
          async (lock) => {
            if (!lock) {
              resolve({ writable: false, release() {} });
              return;
            }
            resolve({ writable: true, release });
            await held;
          },
        )
        .catch(() => resolve({ writable: false, release() {} }));
    } catch {
      resolve({ writable: false, release() {} });
    }
  });
}
