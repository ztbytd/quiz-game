import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Database, Sql } from "./db.ts";
import {
  learningFieldKey,
  type LearningOperation,
  type LearningPatch,
  type LearningRecordData,
  type LearningSessionData,
  type LearningProgressData,
  type LearningBaselineData,
  type LearningSyncStatus,
  type LearningEvent,
  type LearningAcknowledgement,
  type LearningBaselineUpload,
} from "../packages/contracts/learning-sync.ts";

const REQUEST_BYTES = 1048576,
  CHUNK_BYTES = 262144,
  BASELINE_BYTES = 48 * 1024 * 1024;
const DAY_RULE = "Asia/Shanghai" as const;
const wellFormed = (value: string) =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    value,
  );
const id = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !["__proto__", "prototype", "constructor"].includes(value) &&
      !/[\u0000-\u001f]/.test(value) &&
      wellFormed(value),
  );
const opId = id.min(8);
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !value.includes("\u0000") && wellFormed(value));
const version = z.number().int().min(0).max(2147483646);
const positive = z.number().int().min(1).max(2147483646);
const sequence = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);
const date = z
  .string()
  .max(40)
  .refine((value) => Number.isFinite(Date.parse(value)));
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    try {
      return (
        new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value
      );
    } catch {
      return false;
    }
  });
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
function canonical(value: any): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
const digest = (value: unknown) => hash(canonical(value));
const size = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");
const grade = z.enum(["again", "good", "easy"]);
const recordSchema = z
  .object({
    status: z.enum(["new", "learning", "mastered"]),
    attempts: z.number().int().min(0).max(1000000),
    correct: z.number().int().min(0).max(1000000),
    note: text(100000),
    draft: text(100000),
    bookmarked: z.boolean(),
    lastReviewedAt: date.optional(),
    nextReviewAt: date.optional(),
  })
  .strict()
  .refine((value) => value.correct <= value.attempts);
const sessionSchema = z
  .object({
    id,
    title: text(500),
    mode: z.enum(["quiz", "oral", "mock"]),
    questionIds: z.array(id).min(1).max(2000),
    index: z.number().int().min(0),
    answers: z.record(
      id,
      z
        .object({
          text: text(100000),
          revealed: z.boolean(),
          pick: z
            .union([z.number().int().min(0).max(99), z.boolean()])
            .optional(),
          grade: grade.optional(),
        })
        .strict(),
    ),
    startedAt: date,
    completedAt: date.optional(),
    questionSnapshots: z.record(id, z.any()).optional(),
    optionOrders: z
      .record(id, z.array(z.number().int().min(0).max(99)).max(100))
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.questionIds).size === value.questionIds.length &&
      value.index <= value.questionIds.length &&
      Object.keys(value.answers).every((key) =>
        value.questionIds.includes(key),
      ) &&
      Object.keys(value.questionSnapshots || {}).every((key) =>
        value.questionIds.includes(key),
      ) &&
      Object.entries(value.optionOrders || {}).every(
        ([key, values]) =>
          value.questionIds.includes(key) &&
          values.length >= 2 &&
          new Set(values).size === values.length &&
          values.every((v) => v < values.length),
      ),
  );
const progressSchema = z
  .object({
    version: z.literal(3),
    records: z.record(id, recordSchema),
    session: sessionSchema.nullable(),
    history: z.array(sessionSchema).max(500),
    evidence: z.record(id, text(200000)),
    dailyGoal: z.number().int().min(1).max(100),
    activity: z.record(day, z.number().int().min(0).max(1000000)),
    xp: z.number().int().min(0).max(100000000),
  })
  .strict()
  .refine(
    (value) =>
      Object.keys(value.records).length <= 10000 &&
      Object.keys(value.evidence).length <= 10000 &&
      Object.keys(value.activity).length <= 40000 &&
      value.history.every((session) => !!session.completedAt),
  );
const baselineSchema = z
  .object({
    progress: progressSchema,
    questionVersions: z.record(id, positive),
  })
  .strict();
const common = {
  opId,
  deviceId: id,
  source: z.enum(["local", "guest", "backup"]).optional(),
  confirmedImport: z.boolean().optional(),
};
const operationSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...common,
      type: z.literal("attempt"),
      attemptId: id,
      questionId: id,
      questionVersion: positive,
      grade,
      correct: z.boolean().optional(),
      occurredAt: date.optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal("field.set"),
      field: z.enum(["bookmark", "note", "draft", "evidence", "goal"]),
      entityId: id,
      questionVersion: positive.optional(),
      baseVersion: version,
      value: z.union([z.string(), z.boolean(), z.number()]),
      resolvesOpId: opId.optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal("session.complete"),
      session: sessionSchema,
      resolvesOpId: opId.optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal("session.save"),
      baseVersion: version,
      session: sessionSchema.nullable(),
      resolvesOpId: opId.optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal("session.resume"),
      sourceDeviceId: id,
      sourceVersion: version,
      baseVersion: version,
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal("conflict.dismiss"),
      conflictOpId: opId,
    })
    .strict(),
]);
const syncSchema = z
  .object({
    deviceId: id,
    operations: z.array(operationSchema).max(50),
    afterSeq: sequence.optional(),
    cursor: z.string().max(4096).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .refine(
    (value) =>
      !(value.cursor && value.afterSeq !== undefined) &&
      value.operations.every((op) => op.deviceId === value.deviceId),
  );
const baselineInputSchema = z
  .object({
    opId,
    deviceId: id,
    choice: z.enum(["local", "empty"]),
    expectedVersion: z.literal(0),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    backupConfirmed: z.literal(true),
    source: z.enum(["account", "guest"]),
    guestConsent: z.boolean().optional(),
    payloadHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    totalBytes: z.number().int().min(1).max(BASELINE_BYTES).optional(),
    chunkCount: z.number().int().min(1).max(256).optional(),
  })
  .strict()
  .refine((value) => value.source !== "guest" || value.guestConsent === true)
  .refine(
    (value) =>
      value.choice === "empty" ||
      !!(value.payloadHash && value.totalBytes && value.chunkCount),
  );

export class LearningSyncError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "LearningSyncError";
    this.statusCode = statusCode;
    this.code = code;
  }
}
const fail = (status: number, code: string, message: string): never => {
  throw new LearningSyncError(status, code, message);
};
class Conflict extends Error {
  code: string;
  current: { version: number; value: any };
  constructor(code: string, version: number, value: any) {
    super(code);
    this.code = code;
    this.current = { version, value };
  }
}
const emptyRecord = (): LearningRecordData => ({
  status: "new",
  attempts: 0,
  correct: 0,
  note: "",
  draft: "",
  bookmarked: false,
});
const emptyProgress = (): LearningProgressData => ({
  version: 3,
  records: {},
  session: null,
  history: [],
  evidence: {},
  dailyGoal: 10,
  activity: {},
  xp: 0,
});
type Account = {
  owner: string;
  server_seq: string;
  baseline_version: number;
  baseline_fingerprint: string | null;
  cursor_secret: string;
  xp: string;
};

export function createLearningSync(options: {
  db: Database;
  enabled?: boolean | (() => boolean);
}) {
  const { db } = options;
  const enabled = () =>
    typeof options.enabled === "function"
      ? options.enabled()
      : options.enabled === true;
  const requireEnabled = () => {
    if (!enabled())
      fail(
        503,
        "LEARNING_SYNC_DISABLED",
        "学习同步尚未开放，本机记录可继续使用",
      );
  };
  async function account(
    tx: Sql,
    owner: string,
    create = false,
  ): Promise<Account | undefined> {
    if (create)
      await tx.query(
        "INSERT INTO learning_accounts(owner,cursor_secret) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [owner, randomBytes(32).toString("base64url")],
      );
    return (
      await tx.query(
        "SELECT *,server_seq::text AS server_seq,xp::text AS xp FROM learning_accounts WHERE owner=$1" +
          (create ? " FOR UPDATE" : ""),
        [owner],
      )
    ).rows[0];
  }
  async function status(
    owner: string,
    deviceId?: string,
  ): Promise<LearningSyncStatus> {
    if (deviceId !== undefined) id.parse(deviceId);
    const a = await account(db, owner);
    const enrolled = !!(
      a &&
      deviceId &&
      (
        await db.query(
          "SELECT 1 FROM learning_devices WHERE owner=$1 AND device_id=$2 AND baseline_version=$3",
          [owner, deviceId, a.baseline_version],
        )
      ).rows.length
    );
    return {
      enabled: enabled(),
      baselineVersion: a?.baseline_version || 0,
      baselineFingerprint: a?.baseline_fingerprint || null,
      serverSeq: a?.server_seq || "0",
      enrolled,
      dayRule: DAY_RULE,
      maxOperations: 50,
      maxRequestBytes: REQUEST_BYTES,
      baselineChunkBytes: CHUNK_BYTES,
    };
  }
  async function question(
    tx: Sql,
    owner: string,
    questionId: string,
    questionVersion: number,
  ) {
    const saved = (
      await tx.query(
        "SELECT snapshot FROM learning_question_refs WHERE owner=$1 AND question_id=$2 AND question_version=$3",
        [owner, questionId, questionVersion],
      )
    ).rows[0];
    if (saved) return saved.snapshot;
    const publicQuestion = (
      await tx.query(
        "SELECT q AS question FROM releases r CROSS JOIN LATERAL jsonb_array_elements(r.bank->'questions') q WHERE q->>'id'=$1 AND COALESCE((q->>'version')::int,1)=$2 ORDER BY r.id DESC LIMIT 1",
        [questionId, questionVersion],
      )
    ).rows[0]?.question;
    const personal = publicQuestion
      ? undefined
      : (
          await tx.query(
            "SELECT c.question,c.version FROM candidates c WHERE c.id=$1 AND c.owner=$2 AND c.saved=true AND c.version=$3 UNION ALL SELECT v.question,v.version FROM candidate_versions v JOIN candidates c ON c.id=v.question_id WHERE c.id=$1 AND c.owner=$2 AND c.saved=true AND v.version=$3 LIMIT 1",
            [questionId, owner, questionVersion],
          )
        ).rows[0];
    const value =
      publicQuestion ||
      (personal
        ? { ...personal.question, id: questionId, version: questionVersion }
        : undefined);
    if (!value)
      fail(
        400,
        "QUESTION_UNAVAILABLE",
        "题目或指定版本不可用于当前账号，请先恢复公共及个人题库",
      );
    await tx.query(
      "INSERT INTO learning_question_refs(owner,question_id,question_version,snapshot) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING",
      [owner, questionId, questionVersion, JSON.stringify(value)],
    );
    return value;
  }
  async function evidence(tx: Sql, owner: string, key: string) {
    if (
      (
        await tx.query(
          "SELECT 1 FROM learning_fields WHERE owner=$1 AND field='evidence' AND entity_id=$2",
          [owner, key],
        )
      ).rows.length
    )
      return;
    if (
      !(
        await tx.query(
          "SELECT 1 FROM releases r CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.bank->'coverage','[]'::jsonb)) q WHERE q->>'id'=$1 LIMIT 1",
          [key],
        )
      ).rows.length
    )
      fail(400, "EVIDENCE_UNAVAILABLE", "面试要点不存在，请先恢复题库");
  }
  async function session(
    tx: Sql,
    owner: string,
    input: LearningSessionData,
    complete: boolean,
    versions: Record<string, number> = {},
  ) {
    if (complete !== !!input.completedAt)
      fail(
        400,
        "SESSION_STATE_INVALID",
        complete ? "已完成练习需要完成时间" : "未完成练习不能包含完成时间",
      );
    const snapshots: Record<string, any> = {};
    for (const qid of input.questionIds) {
      const supplied = input.questionSnapshots?.[qid];
      const v = positive.parse(
        supplied ? (supplied.version ?? 1) : (versions[qid] ?? 1),
      );
      const canonicalQuestion = await question(tx, owner, qid, v);
      if (
        supplied &&
        (supplied.id !== qid ||
          supplied.prompt !== canonicalQuestion.prompt ||
          supplied.explanation !== canonicalQuestion.explanation ||
          supplied.kind !== canonicalQuestion.kind)
      )
        fail(
          400,
          "QUESTION_SNAPSHOT_MISMATCH",
          "练习题目快照与指定版本不一致，请保留原备份后核对",
        );
      snapshots[qid] = canonicalQuestion;
    }
    return { ...input, questionSnapshots: snapshots };
  }
  async function readRecord(
    tx: Sql,
    owner: string,
    qid: string,
  ): Promise<LearningRecordData> {
    return (
      (
        await tx.query(
          "SELECT data FROM learning_records WHERE owner=$1 AND question_id=$2",
          [owner, qid],
        )
      ).rows[0]?.data || emptyRecord()
    );
  }
  async function saveRecord(
    tx: Sql,
    owner: string,
    qid: string,
    qv: number,
    data: LearningRecordData,
    seq: string,
  ) {
    await tx.query(
      "INSERT INTO learning_records(owner,question_id,question_version,data,updated_seq) VALUES($1,$2,$3,$4::jsonb,$5::bigint) ON CONFLICT(owner,question_id) DO UPDATE SET question_version=EXCLUDED.question_version,data=EXCLUDED.data,updated_seq=EXCLUDED.updated_seq",
      [owner, qid, qv, JSON.stringify(data), seq],
    );
  }
  async function deviceSession(tx: Sql, owner: string, deviceId: string) {
    const row = (
      await tx.query(
        "SELECT * FROM learning_device_sessions WHERE owner=$1 AND device_id=$2",
        [owner, deviceId],
      )
    ).rows[0];
    return { deviceId, version: row?.version || 0, session: row?.data || null };
  }
  async function saveDeviceSession(
    tx: Sql,
    owner: string,
    deviceId: string,
    v: number,
    data: LearningSessionData | null,
    seq: string,
  ) {
    await tx.query(
      "INSERT INTO learning_device_sessions(owner,device_id,version,data,updated_seq) VALUES($1,$2,$3,$4::jsonb,$5::bigint) ON CONFLICT(owner,device_id) DO UPDATE SET version=EXCLUDED.version,data=EXCLUDED.data,updated_seq=EXCLUDED.updated_seq",
      [owner, deviceId, v, JSON.stringify(data), seq],
    );
    return { deviceId, version: v, session: data };
  }
  async function field(tx: Sql, owner: string, name: string, key: string) {
    const row = (
      await tx.query(
        "SELECT version,value FROM learning_fields WHERE owner=$1 AND field=$2 AND entity_id=$3",
        [owner, name, key],
      )
    ).rows[0];
    return (
      row || {
        version: 0,
        value: name === "bookmark" ? false : name === "goal" ? 10 : "",
      }
    );
  }
  async function saveField(
    tx: Sql,
    owner: string,
    name: string,
    key: string,
    v: number,
    value: any,
    seq: string,
  ) {
    await tx.query(
      "INSERT INTO learning_fields(owner,field,entity_id,version,value,updated_seq) VALUES($1,$2,$3,$4,$5::jsonb,$6::bigint) ON CONFLICT(owner,field,entity_id) DO UPDATE SET version=EXCLUDED.version,value=EXCLUDED.value,updated_seq=EXCLUDED.updated_seq",
      [owner, name, key, v, JSON.stringify(value), seq],
    );
  }
  async function conflictResolution(
    tx: Sql,
    owner: string,
    operation: LearningOperation,
    patch: LearningPatch,
  ) {
    const ref =
      operation.type === "conflict.dismiss"
        ? operation.conflictOpId
        : "resolvesOpId" in operation
          ? operation.resolvesOpId
          : undefined;
    if (!ref) return;
    const old = (
      await tx.query(
        "SELECT status,operation FROM learning_operations WHERE owner=$1 AND op_id=$2",
        [owner, ref],
      )
    ).rows[0];
    if (!old || old.status !== "conflict")
      fail(400, "CONFLICT_NOT_FOUND", "待处理冲突不存在");
    if (
      operation.type !== "conflict.dismiss" &&
      (old.operation.type !== operation.type ||
        (operation.type === "field.set" &&
          (old.operation.field !== operation.field ||
            old.operation.entityId !== operation.entityId)))
    )
      fail(400, "CONFLICT_SCOPE_INVALID", "冲突与本次修改的字段不一致");
    patch.resolvedConflictIds = [ref];
  }
  async function apply(
    tx: Sql,
    owner: string,
    a: Account,
    operation: LearningOperation,
    seq: string,
    now: string,
    today: string,
  ): Promise<LearningPatch> {
    if (
      operation.source &&
      operation.source !== "local" &&
      operation.confirmedImport !== true
    )
      fail(
        400,
        "IMPORT_CONFIRMATION_REQUIRED",
        "访客或备份内容需单独确认后才能提交账号",
      );
    const patch: LearningPatch = {};
    // Validate the resolution target before making any mutation.
    await conflictResolution(tx, owner, operation, patch);
    if (operation.type === "conflict.dismiss") return patch;
    if (operation.type === "attempt") {
      const fingerprint = digest({
        questionId: operation.questionId,
        questionVersion: operation.questionVersion,
        grade: operation.grade,
        correct: operation.correct,
        occurredAt: operation.occurredAt,
      });
      const old = (
        await tx.query(
          "SELECT * FROM learning_attempts WHERE owner=$1 AND attempt_id=$2",
          [owner, operation.attemptId],
        )
      ).rows[0];
      if (old) {
        if (old.content_hash !== fingerprint)
          throw new Conflict("ATTEMPT_ID_REUSED", 0, {
            attemptId: old.attempt_id,
            questionId: old.question_id,
            grade: old.grade,
            correct: old.correct,
          });
        return patch;
      }
      const q = await question(
        tx,
        owner,
        operation.questionId,
        operation.questionVersion,
      );
      const record = await readRecord(tx, owner, operation.questionId);
      const passed = operation.correct ?? operation.grade !== "again",
        effective = passed ? operation.grade : "again";
      const due = new Date(
        Date.parse(now) +
          (effective === "again"
            ? 600000
            : (effective === "easy" ? 3 : 1) * 86400000),
      ).toISOString();
      const updated: LearningRecordData = {
        ...record,
        status: effective === "again" ? "learning" : "mastered",
        attempts: record.attempts + 1,
        correct: record.correct + (passed ? 1 : 0),
        lastReviewedAt: now,
        nextReviewAt: due,
      };
      await tx.query(
        "INSERT INTO learning_attempts(owner,attempt_id,question_id,question_version,grade,correct,occurred_at,accepted_at,activity_day,event_seq,content_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::bigint,$11)",
        [
          owner,
          operation.attemptId,
          operation.questionId,
          operation.questionVersion,
          operation.grade,
          operation.correct ?? null,
          operation.occurredAt || null,
          now,
          today,
          seq,
          fingerprint,
        ],
      );
      await saveRecord(
        tx,
        owner,
        operation.questionId,
        operation.questionVersion,
        updated,
        seq,
      );
      const xp =
        Number(a.xp) +
        (operation.correct === false || operation.grade === "again"
          ? 2
          : operation.grade === "easy"
            ? 15
            : 10);
      if (!Number.isSafeInteger(xp))
        throw new Error("Learning XP exceeded safe integer range");
      await tx.query("UPDATE learning_accounts SET xp=$2 WHERE owner=$1", [
        owner,
        xp,
      ]);
      a.xp = String(xp);
      const activity = (
        await tx.query(
          "INSERT INTO learning_activity(owner,day,count) VALUES($1,$2,1) ON CONFLICT(owner,day) DO UPDATE SET count=learning_activity.count+1 RETURNING count",
          [owner, today],
        )
      ).rows[0].count;
      Object.assign(patch, {
        records: { [operation.questionId]: updated },
        xp,
        activity: { [today]: activity },
        questionSnapshots: { [operation.questionId]: q },
      });
    } else if (operation.type === "field.set") {
      const { field: name, entityId: key } = operation;
      if (name === "goal") {
        if (
          key !== "dailyGoal" ||
          typeof operation.value !== "number" ||
          !Number.isInteger(operation.value) ||
          operation.value < 1 ||
          operation.value > 100
        )
          fail(400, "FIELD_VALUE_INVALID", "每日目标须在 1～100 题之间");
      } else if (name === "bookmark") {
        if (typeof operation.value !== "boolean")
          fail(400, "FIELD_VALUE_INVALID", "收藏值必须为布尔值");
      } else {
        text(name === "evidence" ? 200000 : 100000).parse(operation.value);
      }
      let q: any;
      if (name === "evidence") await evidence(tx, owner, key);
      else if (name !== "goal") {
        if (!operation.questionVersion)
          fail(400, "QUESTION_VERSION_REQUIRED", "学习修改需要明确题目版本");
        q = await question(tx, owner, key, operation.questionVersion!);
      }
      const current = await field(tx, owner, name, key);
      if (current.version !== operation.baseVersion)
        throw new Conflict(
          "FIELD_VERSION_CONFLICT",
          current.version,
          current.value,
        );
      const next = current.version + 1;
      await saveField(tx, owner, name, key, next, operation.value, seq);
      patch.fieldVersions = { [learningFieldKey(name, key)]: next };
      if (name === "goal") patch.dailyGoal = operation.value as number;
      else if (name === "evidence")
        patch.evidence = { [key]: operation.value as string };
      else {
        const record = await readRecord(tx, owner, key);
        if (name === "bookmark") record.bookmarked = operation.value as boolean;
        else record[name] = operation.value as string;
        await saveRecord(
          tx,
          owner,
          key,
          operation.questionVersion!,
          record,
          seq,
        );
        patch.records = { [key]: record };
        patch.questionSnapshots = { [key]: q };
      }
    } else if (operation.type === "session.save") {
      const current = await deviceSession(tx, owner, operation.deviceId);
      if (current.version !== operation.baseVersion)
        throw new Conflict(
          "DEVICE_SESSION_CONFLICT",
          current.version,
          current.session,
        );
      const data = operation.session
        ? await session(tx, owner, operation.session, false)
        : null;
      if (
        data &&
        (
          await tx.query(
            "SELECT 1 FROM learning_sessions WHERE owner=$1 AND session_id=$2",
            [owner, data.id],
          )
        ).rows.length
      )
        throw new Conflict(
          "SESSION_ALREADY_COMPLETED",
          current.version,
          current.session,
        );
      patch.deviceSessions = [
        await saveDeviceSession(
          tx,
          owner,
          operation.deviceId,
          current.version + 1,
          data,
          seq,
        ),
      ];
    } else if (operation.type === "session.resume") {
      if (operation.sourceDeviceId === operation.deviceId)
        fail(400, "SESSION_SOURCE_INVALID", "请选择另一台设备的练习");
      const source = await deviceSession(tx, owner, operation.sourceDeviceId),
        target = await deviceSession(tx, owner, operation.deviceId);
      if (source.version !== operation.sourceVersion || !source.session)
        throw new Conflict(
          "SESSION_SOURCE_CHANGED",
          source.version,
          source.session,
        );
      if (target.version !== operation.baseVersion || target.session)
        throw new Conflict(
          "DEVICE_SESSION_CONFLICT",
          target.version,
          target.session,
        );
      patch.deviceSessions = [
        await saveDeviceSession(
          tx,
          owner,
          source.deviceId,
          source.version + 1,
          null,
          seq,
        ),
        await saveDeviceSession(
          tx,
          owner,
          target.deviceId,
          target.version + 1,
          source.session,
          seq,
        ),
      ];
    } else if (operation.type === "session.complete") {
      const data = await session(tx, owner, operation.session, true),
        fingerprint = digest(data);
      const old = (
        await tx.query(
          "SELECT data,content_hash FROM learning_sessions WHERE owner=$1 AND session_id=$2",
          [owner, data.id],
        )
      ).rows[0];
      if (old) {
        if (old.content_hash !== fingerprint)
          throw new Conflict("SESSION_CONTENT_CONFLICT", 1, old.data);
        return patch;
      }
      await tx.query(
        "INSERT INTO learning_sessions(owner,session_id,data,content_hash,completed_seq,device_id) VALUES($1,$2,$3::jsonb,$4,$5::bigint,$6)",
        [
          owner,
          data.id,
          JSON.stringify(data),
          fingerprint,
          seq,
          operation.deviceId,
        ],
      );
      patch.history = [data];
      const active = (
        await tx.query(
          "SELECT device_id,version FROM learning_device_sessions WHERE owner=$1 AND data->>'id'=$2",
          [owner, data.id],
        )
      ).rows;
      patch.deviceSessions = [];
      for (const item of active)
        patch.deviceSessions.push(
          await saveDeviceSession(
            tx,
            owner,
            item.device_id,
            item.version + 1,
            null,
            seq,
          ),
        );
    }
    return patch;
  }
  async function time(tx: Sql) {
    const value = (
      await tx.query(
        "SELECT t::text AS instant,(t AT TIME ZONE 'Asia/Shanghai')::date::text AS day FROM (SELECT clock_timestamp() AS t) x",
      )
    ).rows[0];
    return { now: new Date(value.instant).toISOString(), today: value.day };
  }
  function cursor(a: Account, after: string, upper: string) {
    const encoded = Buffer.from(
      JSON.stringify({ v: 1, owner: a.owner, after, upper }),
    ).toString("base64url");
    return (
      encoded +
      "." +
      createHmac("sha256", a.cursor_secret).update(encoded).digest("base64url")
    );
  }
  function parseCursor(a: Account, value: string) {
    try {
      const [encoded, signature, extra] = value.split(".");
      if (!encoded || !signature || extra) throw Error();
      const expected = createHmac("sha256", a.cursor_secret)
        .update(encoded)
        .digest();
      const actual = Buffer.from(signature, "base64url");
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw Error();
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString());
      if (parsed.v !== 1 || parsed.owner !== a.owner) throw Error();
      sequence.parse(parsed.after);
      sequence.parse(parsed.upper);
      if (
        BigInt(parsed.after) > BigInt(parsed.upper) ||
        BigInt(parsed.upper) > BigInt(a.server_seq)
      )
        throw Error();
      return parsed as { after: string; upper: string };
    } catch {
      fail(
        400,
        "SYNC_CURSOR_INVALID",
        "学习同步游标无效，请保留本机待同步操作并重新拉取",
      );
    }
  }
  async function sync(owner: string, input: unknown) {
    requireEnabled();
    if (size(input) > REQUEST_BYTES)
      fail(413, "SYNC_REQUEST_TOO_LARGE", "同步批次超过 1 MiB，请减少操作数");
    const value = syncSchema.parse(input);
    return db.transaction(async (tx) => {
      const a = (await account(tx, owner, true))!;
      if (!a.baseline_version)
        fail(409, "BASELINE_REQUIRED", "请先备份并明确选择账号学习记录基线");
      if (
        !(
          await tx.query(
            "SELECT 1 FROM learning_devices WHERE owner=$1 AND device_id=$2 AND baseline_version=$3",
            [owner, value.deviceId, a.baseline_version],
          )
        ).rows.length
      )
        fail(
          409,
          "DEVICE_ENROLLMENT_REQUIRED",
          "请先备份本机记录并明确选择使用账号记录",
        );
      const fixed = value.cursor ? parseCursor(a, value.cursor) : undefined;
      const after = fixed?.after || value.afterSeq || "0";
      if (BigInt(after) > BigInt(a.server_seq))
        fail(400, "SYNC_CURSOR_INVALID", "同步位置超过账号当前记录");
      const acknowledgements: LearningAcknowledgement[] = [];
      for (const operation of value.operations) {
        const inputHash = digest(operation),
          old = (
            await tx.query(
              "SELECT input_hash,result FROM learning_operations WHERE owner=$1 AND op_id=$2",
              [owner, operation.opId],
            )
          ).rows[0];
        if (old) {
          if (old.input_hash !== inputHash)
            fail(
              409,
              "OP_ID_REUSED",
              "已发送的操作不能更换内容，请保留原操作并创建新的修改",
            );
          acknowledgements.push({
            ...old.result,
            patch: undefined,
            duplicate: true,
          });
          continue;
        }
        const seq = String(BigInt(a.server_seq) + 1n),
          stamp = await time(tx);
        let event: LearningEvent = {
          opId: operation.opId,
          deviceId: value.deviceId,
          type: operation.type,
          entityId:
            operation.type === "attempt"
              ? operation.questionId
              : operation.type === "field.set"
                ? operation.entityId
                : operation.type === "session.complete"
                  ? operation.session.id
                  : operation.type === "conflict.dismiss"
                    ? operation.conflictOpId
                    : value.deviceId,
          serverSeq: seq,
          status: "accepted",
          acceptedAt: stamp.now,
        };
        await tx.query("SAVEPOINT learning_operation");
        try {
          event.patch = await apply(
            tx,
            owner,
            a,
            operation,
            seq,
            stamp.now,
            stamp.today,
          );
          await tx.query("RELEASE SAVEPOINT learning_operation");
        } catch (error) {
          await tx.query("ROLLBACK TO SAVEPOINT learning_operation");
          await tx.query("RELEASE SAVEPOINT learning_operation");
          a.xp = (await account(tx, owner))!.xp;
          if (error instanceof Conflict)
            event = {
              ...event,
              status: "conflict",
              conflict: {
                code: error.code,
                current: error.current,
                incoming: operation,
              },
            };
          else if (error instanceof LearningSyncError)
            event = {
              ...event,
              status: "rejected",
              code: error.code,
              message: error.message,
            };
          else if (error instanceof z.ZodError)
            event = {
              ...event,
              status: "rejected",
              code: "OPERATION_VALUE_INVALID",
              message: "学习操作内容不符合要求，请保留本机数据后修正",
            };
          else throw error;
        }
        await tx.query(
          "INSERT INTO learning_operations(owner,op_id,device_id,server_seq,type,entity_id,input_hash,operation,result,status,created_at) VALUES($1,$2,$3,$4::bigint,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)",
          [
            owner,
            operation.opId,
            value.deviceId,
            seq,
            operation.type,
            event.entityId,
            inputHash,
            JSON.stringify(operation),
            JSON.stringify(event),
            event.status,
            stamp.now,
          ],
        );
        a.server_seq = seq;
        acknowledgements.push({
          ...event,
          patch: undefined,
        } as LearningAcknowledgement);
      }
      await tx.query(
        "UPDATE learning_accounts SET server_seq=$2::bigint,updated_at=now() WHERE owner=$1",
        [owner, a.server_seq],
      );
      await tx.query(
        "UPDATE learning_devices SET last_seen_at=now() WHERE owner=$1 AND device_id=$2",
        [owner, value.deviceId],
      );
      const upper = fixed?.upper || a.server_seq,
        limit = value.limit || 50;
      const metadata = (
        await tx.query(
          "SELECT op_id,server_seq::text AS seq,octet_length(result::text) AS bytes FROM learning_operations WHERE owner=$1 AND server_seq>$2::bigint AND server_seq<=$3::bigint ORDER BY learning_operations.server_seq LIMIT $4",
          [owner, after, upper, limit],
        )
      ).rows;
      const ids: string[] = [];
      let responseBytes = 0;
      for (const row of metadata) {
        if (ids.length && responseBytes + row.bytes > 512 * 1024) break;
        ids.push(row.op_id);
        responseBytes += row.bytes;
      }
      const events: LearningEvent[] = ids.length
        ? (
            await tx.query(
              "SELECT result FROM learning_operations WHERE owner=$1 AND op_id=ANY($2::text[]) ORDER BY server_seq",
              [owner, ids],
            )
          ).rows.map((row) => row.result)
        : [];
      const last = events.at(-1)?.serverSeq || after,
        hasMore = BigInt(last) < BigInt(upper);
      return {
        acknowledgements,
        events,
        upperSeq: upper,
        lastSeq: hasMore ? last : upper,
        nextCursor: hasMore ? cursor(a, last, upper) : null,
        hasMore,
        baselineVersion: a.baseline_version,
        dayRule: DAY_RULE,
      };
    });
  }
  async function enroll(owner: string, input: unknown) {
    requireEnabled();
    const value = z
      .object({
        deviceId: id,
        baselineVersion: positive,
        choice: z.literal("account"),
        backupConfirmed: z.literal(true),
      })
      .strict()
      .parse(input);
    await db.transaction(async (tx) => {
      const a = (await account(tx, owner, true))!;
      if (!a.baseline_version)
        fail(409, "BASELINE_REQUIRED", "账号尚未选择学习基线");
      if (a.baseline_version !== value.baselineVersion)
        fail(
          409,
          "BASELINE_VERSION_CONFLICT",
          "账号学习基线版本已变化，请重新确认",
        );
      await tx.query(
        "INSERT INTO learning_devices(owner,device_id,baseline_version) VALUES($1,$2,$3) ON CONFLICT(owner,device_id) DO UPDATE SET baseline_version=EXCLUDED.baseline_version,last_seen_at=now()",
        [owner, value.deviceId, a.baseline_version],
      );
    });
    return status(owner, value.deviceId);
  }
  async function uploadView(
    tx: Sql,
    row: any,
  ): Promise<LearningBaselineUpload> {
    const missing =
      row.status === "completed"
        ? null
        : ((
            await tx.query(
              "SELECT i FROM generate_series(0,$2::int-1) i LEFT JOIN learning_baseline_chunks c ON c.upload_id=$1 AND c.chunk_index=i WHERE c.upload_id IS NULL ORDER BY i LIMIT 1",
              [row.id, row.chunk_count],
            )
          ).rows[0]?.i ?? null);
    return {
      uploadId: row.id,
      status: row.status,
      baselineVersion: row.status === "completed" ? 1 : 0,
      nextMissingChunk: missing,
      receivedBytes: row.received_bytes,
      chunkCount: row.chunk_count,
    };
  }
  async function upload(tx: Sql, owner: string, uploadId: string) {
    const row = (
      await tx.query(
        "SELECT * FROM learning_baseline_uploads WHERE id=$1 AND owner=$2",
        [uploadId, owner],
      )
    ).rows[0];
    if (!row) fail(404, "BASELINE_UPLOAD_NOT_FOUND", "基线上传不存在");
    return row;
  }
  async function establish(
    tx: Sql,
    owner: string,
    a: Account,
    row: any,
    raw: unknown,
  ) {
    const parsed = baselineSchema.parse(raw),
      progress = parsed.progress as LearningProgressData;
    const patch: LearningPatch = {
      baseline: progress,
      fieldVersions: {},
      questionSnapshots: {},
      deviceSessions: [],
    };
    for (const [qid, record] of Object.entries(progress.records)) {
      const qv = parsed.questionVersions[qid] || 1,
        q = await question(tx, owner, qid, qv);
      patch.questionSnapshots![qid] = q;
      await saveRecord(tx, owner, qid, qv, record, "1");
      for (const [name, value] of [
        ["bookmark", record.bookmarked],
        ["note", record.note],
        ["draft", record.draft],
      ] as const) {
        await saveField(tx, owner, name, qid, 1, value, "1");
        patch.fieldVersions![learningFieldKey(name, qid)] = 1;
      }
    }
    for (const [key, value] of Object.entries(progress.evidence)) {
      await evidence(tx, owner, key);
      await saveField(tx, owner, "evidence", key, 1, value, "1");
      patch.fieldVersions![learningFieldKey("evidence", key)] = 1;
    }
    await saveField(tx, owner, "goal", "dailyGoal", 1, progress.dailyGoal, "1");
    patch.fieldVersions![learningFieldKey("goal", "dailyGoal")] = 1;
    for (const [key, count] of Object.entries(progress.activity))
      await tx.query(
        "INSERT INTO learning_activity(owner,day,count) VALUES($1,$2,$3)",
        [owner, key, count],
      );
    const histories: LearningSessionData[] = [];
    const seen = new Map<string, string>();
    for (const item of [
      ...progress.history,
      ...(progress.session?.completedAt ? [progress.session] : []),
    ]) {
      const data = await session(
          tx,
          owner,
          item,
          true,
          parsed.questionVersions,
        ),
        fingerprint = digest(data);
      if (seen.has(data.id)) {
        if (seen.get(data.id) !== fingerprint)
          fail(
            400,
            "BASELINE_SESSION_CONFLICT",
            "同一历史练习标识包含不同内容，请先核对备份",
          );
        continue;
      }
      seen.set(data.id, fingerprint);
      histories.push(data);
      await tx.query(
        "INSERT INTO learning_sessions(owner,session_id,data,content_hash,completed_seq,device_id) VALUES($1,$2,$3::jsonb,$4,1,$5)",
        [owner, data.id, JSON.stringify(data), fingerprint, row.device_id],
      );
    }
    progress.history = histories;
    const pending =
      progress.session && !progress.session.completedAt
        ? await session(
            tx,
            owner,
            progress.session,
            false,
            parsed.questionVersions,
          )
        : null;
    progress.session = null;
    patch.deviceSessions = [
      await saveDeviceSession(tx, owner, row.device_id, 1, pending, "1"),
    ];
    const stamp = await time(tx),
      event: LearningEvent = {
        opId: row.op_id,
        deviceId: row.device_id,
        type: "baseline",
        entityId: owner,
        serverSeq: "1",
        status: "accepted",
        acceptedAt: stamp.now,
        patch,
      };
    await tx.query(
      "INSERT INTO learning_operations(owner,op_id,device_id,server_seq,type,entity_id,input_hash,operation,result,status,created_at) VALUES($1,$2,$3,1,'baseline',$1,$4,$5::jsonb,$6::jsonb,'accepted',$7)",
      [
        owner,
        row.op_id,
        row.device_id,
        row.input_hash,
        JSON.stringify({
          fingerprint: row.fingerprint,
          source: row.source,
          guestConsent: row.guest_consent,
        }),
        JSON.stringify(event),
        stamp.now,
      ],
    );
    await tx.query(
      "UPDATE learning_accounts SET baseline_version=1,baseline_fingerprint=$2,baseline_device=$3,server_seq=1,xp=$4,updated_at=now() WHERE owner=$1",
      [owner, row.fingerprint, row.device_id, progress.xp],
    );
    await tx.query(
      "INSERT INTO learning_devices(owner,device_id,baseline_version) VALUES($1,$2,1) ON CONFLICT(owner,device_id) DO UPDATE SET baseline_version=1",
      [owner, row.device_id],
    );
    await tx.query(
      "UPDATE learning_baseline_uploads SET status='completed',updated_at=now() WHERE id=$1",
      [row.id],
    );
    await tx.query("DELETE FROM learning_baseline_chunks WHERE upload_id=$1", [
      row.id,
    ]);
    a.baseline_version = 1;
    a.server_seq = "1";
    return uploadView(tx, { ...row, status: "completed" });
  }
  async function baseline(owner: string, input: unknown) {
    requireEnabled();
    const value = baselineInputSchema.parse(input),
      inputHash = digest(value);
    return db.transaction(async (tx) => {
      const a = (await account(tx, owner, true))!,
        old = (
          await tx.query(
            "SELECT * FROM learning_baseline_uploads WHERE owner=$1 AND op_id=$2",
            [owner, value.opId],
          )
        ).rows[0];
      if (old) {
        if (old.input_hash !== inputHash)
          fail(409, "OP_ID_REUSED", "基线请求标识已用于其他内容");
        return uploadView(tx, old);
      }
      if (a.baseline_version)
        fail(
          409,
          "BASELINE_EXISTS",
          "账号已有唯一学习基线，请选择使用账号记录，其他旧统计保留在本机备份",
        );
      const pending = (
        await tx.query(
          "SELECT count(*)::int AS count,COALESCE(sum(total_bytes),0)::bigint::text AS bytes FROM learning_baseline_uploads WHERE owner=$1 AND status='uploading'",
          [owner],
        )
      ).rows[0];
      if (
        pending.count >= 3 ||
        Number(pending.bytes) + (value.totalBytes || 0) > BASELINE_BYTES
      )
        fail(
          429,
          "BASELINE_UPLOAD_LIMIT",
          "未完成基线上传已达到上限，请先完成或取消已有上传",
        );
      const uploadId = randomUUID();
      const row = (
        await tx.query(
          "INSERT INTO learning_baseline_uploads(id,owner,op_id,device_id,input_hash,fingerprint,payload_hash,total_bytes,chunk_count,source,guest_consent) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
          [
            uploadId,
            owner,
            value.opId,
            value.deviceId,
            inputHash,
            value.fingerprint,
            value.payloadHash || hash(""),
            value.totalBytes || 0,
            value.chunkCount || 0,
            value.source,
            value.guestConsent || false,
          ],
        )
      ).rows[0];
      return value.choice === "empty"
        ? establish(tx, owner, a, row, {
            progress: emptyProgress(),
            questionVersions: {},
          })
        : uploadView(tx, row);
    });
  }
  async function baselineStatus(owner: string, uploadId: string) {
    requireEnabled();
    return uploadView(db, await upload(db, owner, id.parse(uploadId)));
  }
  async function chunk(
    owner: string,
    uploadId: string,
    index: number,
    input: unknown,
  ) {
    requireEnabled();
    const value = z
        .object({ text: text(CHUNK_BYTES) })
        .strict()
        .parse(input),
      byteCount = Buffer.byteLength(value.text, "utf8");
    if (byteCount > CHUNK_BYTES)
      fail(413, "BASELINE_CHUNK_TOO_LARGE", "基线分块超过 256 KiB");
    return db.transaction(async (tx) => {
      await account(tx, owner, true);
      const row = await upload(tx, owner, id.parse(uploadId));
      if (row.status === "completed") return uploadView(tx, row);
      if (!Number.isInteger(index) || index < 0 || index >= row.chunk_count)
        fail(400, "BASELINE_CHUNK_INVALID", "基线分块序号无效");
      const old = (
        await tx.query(
          "SELECT text FROM learning_baseline_chunks WHERE upload_id=$1 AND chunk_index=$2",
          [row.id, index],
        )
      ).rows[0];
      if (old) {
        if (old.text !== value.text)
          fail(
            409,
            "BASELINE_CHUNK_CONFLICT",
            "同一分块不能替换内容，请保留原上传并重新创建",
          );
        return uploadView(tx, row);
      }
      if (row.received_bytes + byteCount > row.total_bytes)
        fail(400, "BASELINE_SIZE_MISMATCH", "基线分块总量超过预先声明大小");
      await tx.query(
        "INSERT INTO learning_baseline_chunks(upload_id,chunk_index,text,byte_count,hash) VALUES($1,$2,$3,$4,$5)",
        [row.id, index, value.text, byteCount, hash(value.text)],
      );
      await tx.query(
        "UPDATE learning_baseline_uploads SET received_bytes=received_bytes+$2,updated_at=now() WHERE id=$1",
        [row.id, byteCount],
      );
      return uploadView(tx, {
        ...row,
        received_bytes: row.received_bytes + byteCount,
      });
    });
  }
  async function completeBaseline(
    owner: string,
    uploadId: string,
    input: unknown,
  ) {
    requireEnabled();
    const value = z.object({ deviceId: id }).strict().parse(input);
    return db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(764121,6)");
      const a = (await account(tx, owner, true))!,
        row = await upload(tx, owner, id.parse(uploadId));
      if (row.device_id !== value.deviceId)
        fail(409, "BASELINE_DEVICE_MISMATCH", "请选择创建基线上传的设备继续");
      if (row.status === "completed") return uploadView(tx, row);
      if (a.baseline_version)
        fail(
          409,
          "BASELINE_EXISTS",
          "另一份基线已经建立，当前上传未覆盖账号记录",
        );
      const chunks = (
        await tx.query(
          "SELECT text,chunk_index FROM learning_baseline_chunks WHERE upload_id=$1 ORDER BY chunk_index",
          [row.id],
        )
      ).rows;
      if (
        chunks.length !== row.chunk_count ||
        chunks.some((part, index) => part.chunk_index !== index)
      )
        fail(
          409,
          "BASELINE_INCOMPLETE",
          "基线尚未上传完整，请继续上传缺少的分块",
        );
      const serialized = chunks.map((part) => part.text).join("");
      if (
        Buffer.byteLength(serialized, "utf8") !== row.total_bytes ||
        hash(serialized) !== row.payload_hash
      )
        fail(
          400,
          "BASELINE_HASH_MISMATCH",
          "基线大小或校验值不一致，账号记录未改变",
        );
      let data: unknown;
      try {
        data = JSON.parse(serialized);
      } catch {
        fail(
          400,
          "BASELINE_FORMAT_INVALID",
          "无法读取基线 JSON，请保留本机备份后重新导入",
        );
      }
      return establish(tx, owner, a, row, data);
    });
  }
  async function cancelBaseline(owner: string, uploadId: string) {
    requireEnabled();
    return db.transaction(async (tx) => {
      await account(tx, owner, true);
      const row = await upload(tx, owner, id.parse(uploadId));
      if (row.status !== "uploading")
        fail(
          409,
          "BASELINE_ALREADY_COMPLETED",
          "已建立的账号基线不能通过取消上传删除",
        );
      await tx.query("DELETE FROM learning_baseline_uploads WHERE id=$1", [
        row.id,
      ]);
      return { deleted: true };
    });
  }
  return {
    status,
    sync,
    enroll,
    baseline,
    baselineStatus,
    chunk,
    completeBaseline,
    cancelBaseline,
  };
}

export function registerLearningRoutes(
  app: FastifyInstance,
  options: {
    db: Database;
    prefix: string;
    enabled?: boolean | (() => boolean);
  },
) {
  const service = createLearningSync(options),
    p = options.prefix;
  app.get(p + "/learning/status", async (req: any) =>
    service.status(req.user.id, req.query.deviceId),
  );
  app.post(
    p + "/learning/enroll",
    { bodyLimit: REQUEST_BYTES },
    async (req: any) => service.enroll(req.user.id, req.body),
  );
  app.post(
    p + "/learning/sync",
    { bodyLimit: REQUEST_BYTES },
    async (req: any) => service.sync(req.user.id, req.body),
  );
  app.post(
    p + "/learning/baseline",
    { bodyLimit: REQUEST_BYTES },
    async (req: any) => service.baseline(req.user.id, req.body),
  );
  app.get(p + "/learning/baseline/:uploadId", async (req: any) =>
    service.baselineStatus(req.user.id, req.params.uploadId),
  );
  app.delete(p + "/learning/baseline/:uploadId", async (req: any) =>
    service.cancelBaseline(req.user.id, req.params.uploadId),
  );
  app.put(
    p + "/learning/baseline/:uploadId/chunks/:index",
    { bodyLimit: REQUEST_BYTES },
    async (req: any) =>
      service.chunk(
        req.user.id,
        req.params.uploadId,
        Number(req.params.index),
        req.body,
      ),
  );
  app.post(
    p + "/learning/baseline/:uploadId/complete",
    { bodyLimit: REQUEST_BYTES },
    async (req: any) =>
      service.completeBaseline(req.user.id, req.params.uploadId, req.body),
  );
  return service;
}
