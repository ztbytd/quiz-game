// Integration checks run only against an explicitly named, initially empty CI database.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { database } from "../server/db.ts";
import { createApp, passwordHash } from "../server/app.ts";
import { issueRecoveryCode } from "../server/account-recovery.ts";
import {
  createBackup,
  verifyRestore,
  extractBackup,
  initializeBackupKey,
} from "../server/encrypted-backup.ts";
import { pgTools } from "../server/backup-postgres.ts";

export async function verifyPostgres() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url)
    throw new Error(
      "TEST_DATABASE_URL is required; DATABASE_URL is never used by this integration test.",
    );
  const parsed = new URL(url),
    name = decodeURIComponent(parsed.pathname.slice(1));
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !/^zhixu_(?:test|ci)(?:_[a-z0-9]+)*$/.test(name)
  )
    throw new Error(
      "Use an explicit empty zhixu_test or zhixu_ci database, optionally suffixed with lowercase test identifiers.",
    );
  const db = await database(url),
    tools = pgTools({ database: name, mode: "connection", databaseUrl: url }),
    base = resolve(tmpdir()),
    work = await mkdtemp(join(base, "zhixu_pg_integration_"));
  await chmod(work, 0o700);
  let app: Awaited<ReturnType<typeof createApp>>["app"] | undefined;
  const origin = "http://postgres-fixture.invalid",
    prefix = "/quiz/api/v1",
    password = "synthetic-postgres-password",
    master = randomBytes(32).toString("base64");
  const result: any = {
    postgres: true,
    syntheticOnly: true,
    realModelCalls: 0,
    productionWrites: 0,
  };
  try {
    const existing = (
      await db.query(
        "SELECT count(*)::int AS total FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','S')",
      )
    ).rows[0].total;
    assert.equal(
      existing,
      0,
      "TEST_DATABASE_URL must point to an initially empty database; existing data is never cleared.",
    );
    const runtime = await createApp({
      db,
      origin,
      worker: false,
      dailyTokens: 1000000,
      learningSyncEnabled: true,
      aiConfigEncryptionKey: master,
      allowPrivateAiUrls: true,
      complete: async () => {
        throw Error(
          "Real models are forbidden in PostgreSQL integration checks",
        );
      },
      providerFactory: () => async () => {
        throw Error(
          "Real models are forbidden in PostgreSQL integration checks",
        );
      },
    });
    app = runtime.app;
    async function request(
      method: string,
      path: string,
      body?: any,
      client?: { cookie: string; csrf: string },
      expected = 200,
    ) {
      const response = await app!.inject({
        method: method as any,
        url: prefix + path,
        headers: {
          origin,
          ...(client
            ? { cookie: client.cookie, "x-csrf-token": client.csrf }
            : {}),
        },
        ...(body === undefined ? {} : { payload: body }),
      });
      assert.equal(
        response.statusCode,
        expected,
        `${method} ${path} unexpected status`,
      );
      return {
        data: response.json(),
        cookie: response.headers["set-cookie"]?.toString().split(";")[0] || "",
      };
    }
    async function learner() {
      const id = randomUUID();
      await db.query(
        "INSERT INTO users(id,username,password) VALUES($1,$1,$2)",
        [id, passwordHash(password)],
      );
      const response = await request("POST", "/auth/login", {
        username: id,
        password,
      });
      return { id, cookie: response.cookie, csrf: response.data.csrf };
    }
    const first = await learner(),
      other = await learner();
    const bank = (await request("GET", "/content/manifest")).data.bank,
      q = bank.questions[0];
    assert.equal(bank.questions.length, 1011);
    // Real PG triggers, precision and numeric sequence paging, including legacy INSERT shape.
    await db.query(
      "INSERT INTO conversations(id,owner,title,mode,updated_at) SELECT $1||'-'||i::text,$1,'CI conversation '||i,'chat','2026-12-01T00:00:00Z'::timestamptz+i*interval '1 microsecond' FROM generate_series(1,155) i",
      [first.id],
    );
    const conversation = first.id + "-1";
    await db.query(
      "INSERT INTO messages(id,conversation_id,role,text,created_at) SELECT $1||'-message-'||lpad(i::text,3,'0'),$2,CASE WHEN i%2=1 THEN 'user' ELSE 'assistant' END,'synthetic message '||i,'2026-12-01T00:00:00Z'::timestamptz+i*interval '1 microsecond' FROM generate_series(1,151) i",
      [first.id, conversation],
    );
    const histories = (
      await request("GET", "/conversations?limit=30", undefined, first)
    ).data;
    assert.equal(histories.items.length, 30);
    assert.equal(histories.hasMore, true);
    const messages = (
      await request(
        "GET",
        `/conversations/${conversation}/messages?limit=40`,
        undefined,
        first,
      )
    ).data;
    assert.equal(messages.messages.length, 40);
    assert.equal(messages.hasOlder, true);
    assert.equal(messages.messages.at(-1).text, "synthetic message 151");
    await request(
      "GET",
      `/conversations/${conversation}/messages`,
      undefined,
      other,
      404,
    );
    result.history = {
      conversations: 155,
      messages: 151,
      privateOwnerIsolation: true,
    };
    const baseline = {
      opId: randomUUID(),
      deviceId: "device-a",
      choice: "empty",
      expectedVersion: 0,
      fingerprint: "a".repeat(64),
      backupConfirmed: true,
      source: "account",
    };
    await request("POST", "/learning/baseline", baseline, first);
    await request(
      "POST",
      "/learning/enroll",
      {
        deviceId: "device-b",
        baselineVersion: 1,
        choice: "account",
        backupConfirmed: true,
      },
      first,
    );
    const attempt = (deviceId: string) => ({
      opId: randomUUID(),
      deviceId,
      type: "attempt",
      attemptId: randomUUID(),
      questionId: q.id,
      questionVersion: q.version || 1,
      grade: "good",
    });
    const one = attempt("device-a"),
      two = attempt("device-b");
    await Promise.all([
      request(
        "POST",
        "/learning/sync",
        { deviceId: "device-a", operations: [one] },
        first,
      ),
      request(
        "POST",
        "/learning/sync",
        { deviceId: "device-b", operations: [two] },
        first,
      ),
    ]);
    await request(
      "POST",
      "/learning/sync",
      { deviceId: "device-a", operations: [one] },
      first,
    );
    assert.equal(
      (
        await db.query(
          "SELECT data FROM learning_records WHERE owner=$1 AND question_id=$2",
          [first.id, q.id],
        )
      ).rows[0].data.attempts,
      2,
    );
    assert.equal(
      (
        await db.query(
          "SELECT xp::text AS xp FROM learning_accounts WHERE owner=$1",
          [first.id],
        )
      ).rows[0].xp,
      "20",
    );
    const page = (
      await request(
        "POST",
        "/learning/sync",
        { deviceId: "device-a", operations: [], afterSeq: "0", limit: 1 },
        first,
      )
    ).data;
    await request(
      "POST",
      "/learning/sync",
      { deviceId: "device-b", operations: [attempt("device-b")] },
      first,
    );
    const next = (
      await request(
        "POST",
        "/learning/sync",
        {
          deviceId: "device-a",
          operations: [],
          cursor: page.nextCursor,
          limit: 100,
        },
        first,
      )
    ).data;
    assert.equal(next.upperSeq, page.upperSeq);
    assert.equal(next.lastSeq, page.upperSeq);
    assert.equal(next.events.length, 2);
    result.learning = {
      attemptDeduplication: true,
      concurrentAccountSequence: true,
      stablePaginationUpper: true,
    };
    const issued = await issueRecoveryCode(db, first.id),
      oldCookie = first.cookie;
    await request("POST", "/auth/recover", {
      username: first.id,
      code: issued.code,
      newPassword: "replacement-postgres-password",
    });
    await request(
      "GET",
      "/me",
      undefined,
      { cookie: oldCookie, csrf: first.csrf },
      401,
    );
    await request(
      "POST",
      "/auth/recover",
      {
        username: first.id,
        code: issued.code,
        newPassword: "replacement-postgres-password",
      },
      undefined,
      400,
    );
    const login = await request("POST", "/auth/login", {
      username: first.id,
      password: "replacement-postgres-password",
    });
    first.cookie = login.cookie;
    first.csrf = login.data.csrf;
    await issueRecoveryCode(db, first.id);
    await request(
      "PUT",
      "/ai-settings",
      {
        baseUrl: "http://127.0.0.1:65530/v1",
        model: "synthetic-model",
        apiKey: "synthetic-key-not-real",
      },
      first,
    );
    await db.query(
      "INSERT INTO usage(owner,reserved) VALUES($1,246) ON CONFLICT(owner,day) DO UPDATE SET reserved=246",
      [first.id],
    );
    for (const status of ["queued", "running"])
      await db.query(
        "INSERT INTO runs(id,owner,kind,key,input,status,reserved) VALUES($1,$2,'chat',$1,'{}'::jsonb,$3,123)",
        [randomUUID(), first.id, status],
      );
    result.recovery = { oneTime: true, oldSessionsRevoked: true };
    const directory = join(work, "encrypted"),
      keyFile = join(work, "backup.key"),
      environmentFile = join(work, "environment.private");
    await initializeBackupKey(keyFile);
    await writeFile(
      environmentFile,
      `AI_CONFIG_ENCRYPTION_KEY=${master}\nAPP_ORIGIN=${origin}\nAI_ALLOW_PRIVATE_URLS=true\n`,
      { mode: 0o600 },
    );
    const backup = await createBackup({
      database: name,
      mode: "connection",
      databaseUrl: url,
      directory,
      keyFile,
      environmentFile,
      onSnapshot: async () => {
        await db.query(
          "INSERT INTO users(id,username,password) VALUES('after-snapshot-only','after-snapshot-only',$1)",
          [passwordHash(password)],
        );
        await db.query(
          "INSERT INTO messages(id,conversation_id,role,text) VALUES('after-snapshot-message',$1,'user','synthetic post-snapshot message')",
          [conversation],
        );
      },
    });
    const manifest = JSON.parse(
      await readFile(join(backup.bundlePath, "manifest.json"), "utf8"),
    );
    assert.equal(
      manifest.tables.find((table: any) => table.name === "users").rows,
      "2",
    );
    assert.equal(
      (await db.query("SELECT count(*)::text AS count FROM users")).rows[0]
        .count,
      "3",
    );
    const hashes: Record<string, string> = {};
    for (const table of manifest.tables)
      hashes[table.name] = (await tools.rowHash(table.name)).sha256;
    const restored = await verifyRestore({
      database: name,
      mode: "connection",
      databaseUrl: url,
      bundlePath: backup.bundlePath,
      keyFile,
    });
    assert.equal(restored.cloneDropped, true);
    assert.equal(restored.personalKeysVerified, 1);
    assert.equal(restored.tasksQuarantined, 2);
    assert.ok(
      restored.sessionsRevoked >= 1 && restored.recoveryCodesRevoked >= 1,
    );
    for (const table of manifest.tables)
      assert.equal(
        (await tools.rowHash(table.name)).sha256,
        hashes[table.name],
        "Restore validation must not modify its source database",
      );
    const remaining = (
      await db.query(
        "SELECT datname FROM pg_database WHERE datname LIKE 'zhixu_restore_check_%'",
      )
    ).rows;
    assert.equal(remaining.length, 0);
    const extracted = await extractBackup({
      bundlePath: backup.bundlePath,
      keyFile,
      destination: join(work, "operator-extract"),
    });
    assert.equal(extracted.files.length, 3);
    result.backup = {
      snapshotConcurrentWriteExcluded: true,
      sourceRowsUntouched: true,
      tableCount: manifest.tables.length,
      bankQuestions: backup.questionCount,
      backupSeconds: backup.seconds,
      restore: restored,
      operatorExtraction: true,
    };
    console.log(JSON.stringify(result));
  } finally {
    await app?.close();
    await db.close();
    const rel = relative(base, resolve(work));
    if (
      !rel.startsWith("zhixu_pg_integration_") ||
      rel.includes("..") ||
      isAbsolute(rel)
    )
      throw new Error(
        "Temporary integration directory failed its cleanup boundary check",
      );
    await rm(work, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  void verifyPostgres().catch(() => {
    console.error(
      "PostgreSQL 集成验证失败；仅允许独立空测试库，请检查私有测试配置与 PostgreSQL 工具。",
    );
    process.exitCode = 1;
  });
