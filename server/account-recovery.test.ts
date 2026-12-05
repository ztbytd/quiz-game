import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.ts";
import { createApp, passwordHash } from "./app.ts";
import { issueRecoveryCode } from "./account-recovery.ts";

const origin = "http://recovery.example";
async function fixture(t: TestContext) {
  const db = await database(undefined, ":memory:");
  const { app } = await createApp({
    db,
    origin,
    dailyTokens: 0,
    worker: false,
  });
  t.after(async () => {
    await app.close();
    await db.close();
  });
  await db.query(
    "INSERT INTO users(id,username,password) VALUES('user','learner',$1),('other','other',$2)",
    [passwordHash("original-password-123"), passwordHash("other-password-123")],
  );
  const request = async (
    path: string,
    payload: any,
    expected = 200,
    extra: Record<string, string> = {},
  ) => {
    const response = await app.inject({
      method: "POST",
      url: "/quiz/api/v1" + path,
      headers: { origin, ...extra },
      payload,
    });
    assert.equal(response.statusCode, expected, response.body);
    return response;
  };
  return { db, app, request };
}

test("recovery changes the password once, revokes every old session and stores no plaintext code", async (t) => {
  const f = await fixture(t);
  const first = await f.request("/auth/login", {
    username: "learner",
    password: "original-password-123",
  });
  const second = await f.request("/auth/login", {
    username: "learner",
    password: "original-password-123",
  });
  const issued = await issueRecoveryCode(f.db, "learner");
  const data =
    JSON.stringify(
      (await f.db.query("SELECT * FROM account_recovery_codes")).rows,
    ) + JSON.stringify((await f.db.query("SELECT * FROM audits")).rows);
  assert.equal(data.includes(issued.code), false);
  const body = {
    username: "learner",
    code: issued.code,
    newPassword: "replacement-password-456",
  };
  await f.request("/auth/recover", body);
  for (const response of [first, second]) {
    const cookie = String(response.headers["set-cookie"]).split(";")[0]!;
    assert.equal(
      (
        await f.app.inject({
          method: "GET",
          url: "/quiz/api/v1/me",
          headers: { cookie },
        })
      ).statusCode,
      401,
    );
  }
  await f.request("/auth/recover", body, 400);
  await f.request(
    "/auth/login",
    { username: "learner", password: "original-password-123" },
    401,
  );
  await f.request("/auth/login", {
    username: "learner",
    password: "replacement-password-456",
  });
  await f.request("/auth/login", {
    username: "other",
    password: "other-password-123",
  });
});

test("five wrong secrets exhaust one recovery code, while a new operator-issued code works", async (t) => {
  const f = await fixture(t),
    issued = await issueRecoveryCode(f.db, "learner");
  const wrong =
    issued.code.slice(0, issued.code.indexOf(".") + 1) + "a".repeat(43);
  for (let index = 0; index < 5; index++)
    await f.request(
      "/auth/recover",
      {
        username: "learner",
        code: wrong,
        newPassword: "replacement-password-456",
      },
      400,
    );
  assert.equal(
    (await f.db.query("SELECT attempts FROM account_recovery_codes")).rows[0]
      .attempts,
    5,
  );
  await f.request(
    "/auth/recover",
    {
      username: "learner",
      code: issued.code,
      newPassword: "replacement-password-456",
    },
    400,
  );
  const renewed = await issueRecoveryCode(f.db, "learner");
  await f.request("/auth/recover", {
    username: "learner",
    code: renewed.code,
    newPassword: "replacement-password-456",
  });
});

test("expired, revoked, wrong-owner and nonexistent credentials return the same result", async (t) => {
  const f = await fixture(t),
    old = await issueRecoveryCode(f.db, "learner"),
    current = await issueRecoveryCode(f.db, "learner");
  const results = [];
  for (const [username, code] of [
    ["learner", old.code],
    ["other", current.code],
    ["not-a-user", current.code],
    ["learner", "ZX-" + "a".repeat(22) + "." + "b".repeat(43)],
  ]) {
    results.push(
      (
        await f.request(
          "/auth/recover",
          { username, code, newPassword: "replacement-password-456" },
          400,
        )
      ).json().error,
    );
  }
  await f.db.query(
    "UPDATE account_recovery_codes SET expires_at=now()-interval '1 second'",
  );
  results.push(
    (
      await f.request(
        "/auth/recover",
        {
          username: "learner",
          code: current.code,
          newPassword: "replacement-password-456",
        },
        400,
      )
    ).json().error,
  );
  assert.equal(new Set(results).size, 1);
  await f.request("/auth/login", {
    username: "learner",
    password: "original-password-123",
  });
});

test("concurrent redemption has one winner and origin or password validation never consumes a valid code", async (t) => {
  const f = await fixture(t),
    issued = await issueRecoveryCode(f.db, "learner");
  const body = {
    username: "learner",
    code: issued.code,
    newPassword: "replacement-password-456",
  };
  await f.request("/auth/recover", body, 403, {
    origin: "http://unrelated.example",
  });
  await f.request("/auth/recover", { ...body, newPassword: "short" }, 400);
  const outcomes = await Promise.all([
    f.app.inject({
      method: "POST",
      url: "/quiz/api/v1/auth/recover",
      headers: { origin },
      payload: body,
    }),
    f.app.inject({
      method: "POST",
      url: "/quiz/api/v1/auth/recover",
      headers: { origin },
      payload: body,
    }),
  ]);
  assert.deepEqual(outcomes.map((r) => r.statusCode).sort(), [200, 400]);
  assert.equal(
    (
      await f.db.query(
        "SELECT count(*)::int AS n FROM audits WHERE action='account.recovery.redeem'",
      )
    ).rows[0].n,
    1,
  );
});
