/** All sequence values are decimal strings; versions are per-field integers. */
export type LearningGrade = "again" | "good" | "easy";
export interface LearningRecordData {
  status: "new" | "learning" | "mastered";
  attempts: number;
  correct: number;
  note: string;
  draft: string;
  bookmarked: boolean;
  lastReviewedAt?: string;
  nextReviewAt?: string;
}
export interface LearningSessionData {
  id: string;
  title: string;
  mode: "quiz" | "oral" | "mock";
  questionIds: string[];
  index: number;
  startedAt: string;
  completedAt?: string;
  answers: Record<
    string,
    {
      text: string;
      revealed: boolean;
      pick?: number | boolean;
      grade?: LearningGrade;
    }
  >;
  questionSnapshots?: Record<string, any>;
  optionOrders?: Record<string, number[]>;
}
export interface LearningProgressData {
  version: 3;
  records: Record<string, LearningRecordData>;
  session: LearningSessionData | null;
  history: LearningSessionData[];
  evidence: Record<string, string>;
  dailyGoal: number;
  activity: Record<string, number>;
  xp: number;
}
export type LearningField = "bookmark" | "note" | "draft" | "evidence" | "goal";
export const learningFieldKey = (field: LearningField, entityId: string) =>
  `${field}:${entityId}`;
export interface LearningDeviceSession {
  deviceId: string;
  version: number;
  session: LearningSessionData | null;
}
/** Map entries merge by key; scalar totals replace. history entries merge by stable session.id. */
export interface LearningPatch {
  baseline?: LearningProgressData;
  records?: Record<string, LearningRecordData>;
  evidence?: Record<string, string>;
  activity?: Record<string, number>;
  xp?: number;
  dailyGoal?: number;
  fieldVersions?: Record<string, number>;
  history?: LearningSessionData[];
  deviceSessions?: LearningDeviceSession[];
  questionSnapshots?: Record<string, any>;
  resolvedConflictIds?: string[];
}
interface OperationBase {
  opId: string;
  deviceId: string;
  source?: "local" | "guest" | "backup";
  /** Explicitly required for guest/backup operations; importing a local backup alone does not sync it. */
  confirmedImport?: boolean;
}
export type LearningOperation = OperationBase &
  (
    | {
        type: "attempt";
        attemptId: string;
        questionId: string;
        questionVersion: number;
        grade: LearningGrade;
        correct?: boolean;
        occurredAt?: string;
      }
    | {
        type: "field.set";
        field: LearningField;
        entityId: string;
        questionVersion?: number;
        baseVersion: number;
        value: string | boolean | number;
        resolvesOpId?: string;
      }
    | {
        type: "session.complete";
        session: LearningSessionData;
        resolvesOpId?: string;
      }
    | {
        type: "session.save";
        baseVersion: number;
        session: LearningSessionData | null;
        resolvesOpId?: string;
      }
    | {
        type: "session.resume";
        sourceDeviceId: string;
        sourceVersion: number;
        baseVersion: number;
      }
    | { type: "conflict.dismiss"; conflictOpId: string }
  );
export interface LearningConflict {
  code: string;
  current: { version: number; value: any };
  incoming: any;
}
export interface LearningAcknowledgement {
  opId: string;
  serverSeq: string;
  status: "accepted" | "conflict" | "rejected";
  duplicate?: boolean;
  code?: string;
  message?: string;
  conflict?: LearningConflict;
}
export interface LearningEvent extends LearningAcknowledgement {
  deviceId: string;
  type: string;
  entityId: string;
  acceptedAt: string;
  patch?: LearningPatch;
}
export interface LearningSyncInput {
  deviceId: string;
  operations: LearningOperation[];
  afterSeq?: string;
  cursor?: string;
  limit?: number;
}
export interface LearningSyncResult {
  acknowledgements: LearningAcknowledgement[];
  events: LearningEvent[];
  upperSeq: string;
  lastSeq: string;
  nextCursor: string | null;
  hasMore: boolean;
  baselineVersion: number;
  dayRule: "Asia/Shanghai";
}
export interface LearningSyncStatus {
  enabled: boolean;
  baselineVersion: number;
  baselineFingerprint: string | null;
  serverSeq: string;
  enrolled: boolean;
  dayRule: "Asia/Shanghai";
  maxOperations: 50;
  maxRequestBytes: 1048576;
  baselineChunkBytes: 262144;
}
export interface LearningEnrollmentInput {
  deviceId: string;
  baselineVersion: number;
  choice: "account";
  backupConfirmed: true;
}
export interface LearningBaselineData {
  progress: LearningProgressData;
  questionVersions: Record<string, number>;
}
export interface LearningBaselineInput {
  opId: string;
  deviceId: string;
  choice: "local" | "empty";
  expectedVersion: 0;
  fingerprint: string;
  backupConfirmed: true;
  source: "account" | "guest";
  guestConsent?: boolean;
  payloadHash?: string;
  totalBytes?: number;
  chunkCount?: number;
}
export interface LearningBaselineUpload {
  uploadId: string;
  status: "uploading" | "completed";
  baselineVersion: number;
  nextMissingChunk: number | null;
  receivedBytes: number;
  chunkCount: number;
}
