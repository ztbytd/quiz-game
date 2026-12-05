// Cross-device UI acceptance. All accounts, baseline uploads and sync events are fixtures.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { openAiAccount } = require("./ai-navigation-helpers.cjs");
const root = path.resolve(__dirname, ".."),
  bank = JSON.parse(
    fs.readFileSync(path.join(root, "src/data/bank.json"), "utf8"),
  );
const question = bank.questions.find((q) => q.kind === "oral"),
  second = bank.questions.find(
    (q) => q.kind === "oral" && q.id !== question.id,
  ),
  qid = question.id;
const site = new URL(process.env.BASE_URL || "http://127.0.0.1:4176/quiz/");
site.hash = site.search = "";
if (!site.pathname.endsWith("/")) site.pathname += "/";
const url = (route) => site.href + "#" + route,
  engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const filter =
    process.argv.find((a) => a.startsWith("--filter="))?.slice(9) || "",
  widthFilter = Number(
    process.argv.find((a) => a.startsWith("--width="))?.slice(8) || 0,
  );
const output = path.join(root, "test-results/learning-sync"),
  chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const clone = (value) => JSON.parse(JSON.stringify(value)),
  pause = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = (id) => "sync-owner-" + id;
const record = (note) => ({
  status: "learning",
  attempts: 7,
  correct: 5,
  note,
  draft: "",
  bookmarked: false,
});
const emptyProgress = () => ({
  version: 3,
  records: {},
  session: null,
  history: [],
  evidence: {},
  code: {},
  dailyGoal: 10,
  activity: {},
  xp: 0,
});
const progress = (xp = 70, note = "账号已有笔记") => ({
  ...emptyProgress(),
  records: { [qid]: record(note) },
  xp,
});
const session = (device, title) => ({
  id: "session-" + device,
  title,
  mode: "oral",
  questionIds: [qid, second.id],
  index: 0,
  startedAt: "2026-12-05T00:00:00Z",
  answers: {},
  questionSnapshots: { [qid]: question, [second.id]: second },
});
const panel = (page) =>
  page.getByRole("region", { name: "跨端同步", exact: true });
async function until(read, predicate, message, timeout = 10000) {
  let value;
  const deadline = Date.now() + timeout;
  do {
    value = await read();
    if (predicate(value)) return value;
    await pause(30);
  } while (Date.now() < deadline);
  assert.ok(predicate(value), message + ": " + JSON.stringify(value));
  return value;
}
function serverFixture(options = {}) {
  function account(xp, note) {
    return {
      baselineVersion: options.fresh ? 0 : 1,
      progress: progress(xp, note),
      versions: {
        ["note:" + qid]: 1,
        ["draft:" + qid]: 1,
        ["bookmark:" + qid]: 1,
        "goal:dailyGoal": 1,
      },
      devices: {},
      events: [],
      acks: new Map(),
      attemptIds: new Set(),
      enrolled: new Set(),
      uploads: new Map(),
    };
  }
  const server = {
    accounts: {
      a: account(70, "账号已有笔记"),
      b: account(20, "乙账号独立笔记"),
    },
    requests: [],
    operations: [],
    appliedAttempts: 0,
  };
  function event(account, op, status = "accepted", patch, extra = {}) {
    const item = {
      opId: op.opId,
      deviceId: op.deviceId,
      type: op.type,
      entityId: op.entityId || op.questionId || op.deviceId,
      serverSeq: String(account.events.length + 1),
      status,
      acceptedAt: "2026-12-05T00:00:00Z",
      ...extra,
      ...(patch ? { patch } : {}),
    };
    account.events.push(item);
    account.acks.set(op.opId, item);
    return item;
  }
  function baseline(account, deviceId) {
    account.baselineVersion = 1;
    const local = clone(account.progress);
    delete local.code;
    const patch = {
      baseline: { ...local, session: null },
      fieldVersions: clone(account.versions),
      questionSnapshots: { [qid]: question, [second.id]: second },
      deviceSessions: Object.values(account.devices),
    };
    event(
      account,
      { opId: "baseline-fixture", deviceId, type: "baseline" },
      "accepted",
      patch,
    );
  }
  if (!options.fresh) {
    for (const [id, account] of Object.entries(server.accounts)) {
      if (options.remoteSession && id === "a")
        account.devices.remote = {
          deviceId: "remote",
          version: 4,
          session: session("remote", "另一台设备未完成的上传练习"),
        };
      baseline(account, "fixture-origin");
    }
  }
  server.seedBaseline = baseline;
  server.externalNote = (account, text) => {
    account.progress.records[qid].note = text;
    account.versions["note:" + qid]++;
    event(
      account,
      {
        opId: "external-note-" + account.events.length,
        deviceId: "remote",
        type: "field.set",
        entityId: qid,
      },
      "accepted",
      {
        records: { [qid]: clone(account.progress.records[qid]) },
        fieldVersions: { ["note:" + qid]: account.versions["note:" + qid] },
      },
    );
  };
  server.apply = (account, op, state) => {
    if (account.acks.has(op.opId))
      return {
        ...clone(account.acks.get(op.opId)),
        patch: undefined,
        duplicate: true,
      };
    server.operations.push(clone(op));
    let patch = {};
    if (op.type === "field.set") {
      if (op.field === "note" && state.conflictNote) {
        server.externalNote(account, state.conflictNote);
        state.conflictNote = "";
      }
      const key = op.field + ":" + op.entityId,
        currentVersion = account.versions[key] || 0;
      const currentValue =
        op.field === "goal"
          ? account.progress.dailyGoal
          : op.field === "evidence"
            ? account.progress.evidence[op.entityId] || ""
            : op.field === "bookmark"
              ? account.progress.records[op.entityId]?.bookmarked || false
              : account.progress.records[op.entityId]?.[op.field] || "";
      if (op.field === "note" && state.rejectNote) {
        state.rejectNote = false;
        return event(account, op, "rejected", undefined, {
          code: "OPERATION_VALUE_INVALID",
          message: "合成拒绝：请修正笔记后重试，原内容已保留。",
        });
      }
      if (op.baseVersion !== currentVersion)
        return event(account, op, "conflict", undefined, {
          code: "FIELD_VERSION_CONFLICT",
          message: "两台设备修改了同一字段，两份内容都已保留。",
          conflict: {
            code: "FIELD_VERSION_CONFLICT",
            current: { version: currentVersion, value: clone(currentValue) },
            incoming: clone(op),
          },
        });
      account.versions[key] = currentVersion + 1;
      if (op.field === "goal") {
        account.progress.dailyGoal = op.value;
        patch.dailyGoal = op.value;
      } else if (op.field === "evidence") {
        account.progress.evidence[op.entityId] = op.value;
        patch.evidence = { [op.entityId]: op.value };
      } else {
        account.progress.records[op.entityId] ||= record("");
        account.progress.records[op.entityId][
          op.field === "bookmark" ? "bookmarked" : op.field
        ] = op.value;
        patch.records = {
          [op.entityId]: clone(account.progress.records[op.entityId]),
        };
      }
      patch.fieldVersions = { [key]: currentVersion + 1 };
      if (op.resolvesOpId) patch.resolvedConflictIds = [op.resolvesOpId];
    } else if (op.type === "attempt") {
      if (!account.attemptIds.has(op.attemptId)) {
        account.attemptIds.add(op.attemptId);
        server.appliedAttempts++;
        const r = (account.progress.records[op.questionId] ||= record(""));
        r.attempts++;
        r.correct += op.correct === false || op.grade === "again" ? 0 : 1;
        r.status = op.grade === "again" ? "learning" : "mastered";
        const day = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Shanghai",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(op.occurredAt));
        account.progress.activity[day] =
          (account.progress.activity[day] || 0) + 1;
        account.progress.xp +=
          op.correct === false || op.grade === "again"
            ? 2
            : op.grade === "easy"
              ? 15
              : 10;
      }
      patch = {
        xp: account.progress.xp,
        activity: clone(account.progress.activity),
        records: {
          [op.questionId]: clone(account.progress.records[op.questionId]),
        },
      };
    } else if (op.type === "session.save") {
      const version = (account.devices[op.deviceId]?.version || 0) + 1;
      account.devices[op.deviceId] = {
        deviceId: op.deviceId,
        version,
        session: clone(op.session),
      };
      patch.deviceSessions = [clone(account.devices[op.deviceId])];
    } else if (op.type === "session.resume") {
      const source = account.devices[op.sourceDeviceId];
      assert.ok(source?.session);
      assert.equal(source.version, op.sourceVersion);
      const value = clone(source.session);
      source.version++;
      source.session = null;
      const target = {
        deviceId: op.deviceId,
        version: (account.devices[op.deviceId]?.version || 0) + 1,
        session: value,
      };
      account.devices[op.deviceId] = target;
      patch.deviceSessions = [clone(source), clone(target)];
    } else if (op.type === "session.complete") {
      const index = account.progress.history.findIndex(
        (x) => x.id === op.session.id,
      );
      if (index < 0) account.progress.history.push(clone(op.session));
      else account.progress.history[index] = clone(op.session);
      patch.history = [clone(op.session)];
    } else if (op.type === "conflict.dismiss")
      patch.resolvedConflictIds = [op.conflictOpId];
    else throw new Error("Unhandled fixture operation " + op.type);
    return event(account, op, "accepted", patch);
  };
  return server;
}
async function install(page, server, options = {}) {
  const deviceId = options.deviceId || "device-a",
    accountId = options.owner || "a",
    joined = !!options.joined;
  const initial = options.local || progress(70, "接入前的本机笔记");
  if (options.localSession)
    initial.session = session(deviceId, "当前设备独立练习");
  initial.code = { "local-lab": "本机代码草稿不得上传" };
  const projection = {
    progress: clone(server.accounts[accountId].progress),
    fieldVersions: clone(server.accounts[accountId].versions),
    devices: {},
    questionSnapshots: { [qid]: question, [second.id]: second },
  };
  const localSync = {
    version: 1,
    deviceId,
    joined,
    baselineVersion: joined ? 1 : 0,
    serverSeq: "0",
    projection,
    outbox: [],
    issues: [],
  };
  if (joined) server.accounts[accountId].enrolled.add(deviceId);
  const state = {
    owner: accountId,
    authenticated: true,
    supported: true,
    deviceId,
    unexpected: [],
    errors: [],
    requests: [],
    syncRequests: [],
    baselinePosts: [],
    failAfterApply: false,
    holdSync: false,
    held: [],
    conflictNote: "",
    rejectNote: false,
    invalidCursor: false,
  };
  await page.addInitScript(
    ({ accountId, deviceId, initial, localSync }) => {
      if (sessionStorage.getItem("learning-fixture-seeded")) return;
      sessionStorage.setItem("learning-fixture-seeded", "1");
      localStorage.setItem("zhixu-active-account", "sync-owner-" + accountId);
      localStorage.setItem("zhixu-learning.v3.reset-complete", "done");
      localStorage.setItem("zhixu-learning-device", deviceId);
      localStorage.setItem(
        "zhixu-learning.v3.pending:sync-owner-" + accountId,
        JSON.stringify({
          version: 1,
          revision: Date.now(),
          progress: initial,
          sync: localSync,
        }),
      );
    },
    { accountId, deviceId, initial, localSync },
  );
  state.release = async () => {
    for (const held of state.held.splice(0))
      await held.route
        .fulfill({
          contentType: "application/json",
          body: JSON.stringify(held.data),
        })
        .catch((error) => {
          if (!/closed|handled|interception|cancel|abort/i.test(error.message))
            throw error;
        });
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request(),
      parsed = new URL(request.url()),
      endpoint = parsed.pathname.match(/\/api\/v1(\/.*)$/)?.[1],
      method = request.method();
    if (
      !endpoint &&
      parsed.origin === site.origin &&
      ["GET", "HEAD"].includes(method)
    )
      return route.continue();
    const currentOwner = state.owner,
      account = server.accounts[currentOwner];
    state.requests.push({ method, endpoint, owner: currentOwner });
    server.requests.push({ method, endpoint, owner: currentOwner, deviceId });
    let data,
      status = 200;
    if (endpoint === "/content/manifest" && method === "GET")
      data = { release: "1", schemaVersion: 1, bank };
    else if (endpoint === "/me" && method === "GET") {
      status = state.authenticated ? 200 : 401;
      data = state.authenticated
        ? {
            user: {
              id: owner(state.owner),
              username: "sync_" + state.owner,
              role: "learner",
            },
            enabled: true,
            csrf: "fixture-csrf",
            capabilities: state.supported ? { learningSync: 1 } : {},
          }
        : { error: "请先登录" };
    } else if (endpoint === "/usage" && method === "GET")
      data = { consumed: 0, reserved: 0, limit: 300000 };
    else if (
      ["/conversations", "/my/questions", "/runs", "/notes"].includes(
        endpoint,
      ) &&
      method === "GET"
    )
      data = { items: [] };
    else if (endpoint?.startsWith("/learning/status") && method === "GET")
      data = {
        enabled: true,
        baselineVersion: account.baselineVersion,
        baselineFingerprint: account.baselineVersion
          ? "fixture-fingerprint"
          : null,
        serverSeq: String(account.events.length),
        enrolled: account.enrolled.has(parsed.searchParams.get("deviceId")),
        dayRule: "Asia/Shanghai",
        maxOperations: 50,
        maxRequestBytes: 1048576,
        baselineChunkBytes: 262144,
      };
    else if (endpoint === "/learning/enroll" && method === "POST") {
      const body = request.postDataJSON();
      assert.equal(body.choice, "account");
      assert.equal(body.backupConfirmed, true);
      assert.equal(body.baselineVersion, account.baselineVersion);
      account.enrolled.add(body.deviceId);
      data = { ok: true, baselineVersion: 1 };
    } else if (endpoint === "/learning/baseline" && method === "POST") {
      const body = request.postDataJSON();
      state.baselinePosts.push(body);
      assert.equal(body.backupConfirmed, true);
      assert.equal(body.expectedVersion, 0);
      assert.ok(["local", "empty"].includes(body.choice));
      const upload = { id: "fixture-upload-" + deviceId, chunks: [], body };
      account.uploads.set(upload.id, upload);
      if (body.choice === "empty") {
        account.progress = emptyProgress();
        server.seedBaseline(account, deviceId);
        account.enrolled.add(deviceId);
      }
      data = {
        uploadId: upload.id,
        status: body.choice === "empty" ? "completed" : "uploading",
        baselineVersion: body.choice === "empty" ? 1 : 0,
        nextMissingChunk: body.choice === "empty" ? null : 0,
        receivedBytes: 0,
        chunkCount: body.chunkCount || 0,
      };
    } else if (
      /^\/learning\/baseline\/[^/]+\/chunks\/\d+$/.test(endpoint || "") &&
      method === "PUT"
    ) {
      const parts = endpoint.split("/"),
        upload = account.uploads.get(parts[3]);
      assert.ok(upload);
      upload.chunks[Number(parts[5])] = request.postDataJSON().text;
      data = { ok: true };
    } else if (
      /^\/learning\/baseline\/[^/]+\/complete$/.test(endpoint || "") &&
      method === "POST"
    ) {
      const upload = account.uploads.get(endpoint.split("/")[3]);
      assert.ok(upload);
      const payload = JSON.parse(upload.chunks.join(""));
      assert.equal(
        payload.progress.code,
        undefined,
        "Code drafts stay on the device",
      );
      account.progress = {
        ...emptyProgress(),
        ...payload.progress,
        session: null,
      };
      account.versions = {};
      for (const id of Object.keys(account.progress.records))
        for (const field of ["note", "draft", "bookmark"])
          account.versions[field + ":" + id] = 1;
      account.versions["goal:dailyGoal"] = 1;
      server.seedBaseline(account, deviceId);
      account.enrolled.add(deviceId);
      data = { ok: true, baselineVersion: 1 };
    } else if (endpoint === "/learning/sync" && method === "POST") {
      const body = request.postDataJSON();
      state.syncRequests.push(clone(body));
      assert.equal(body.deviceId, deviceId);
      assert.ok(body.operations.length <= 50);
      assert.ok(body.operations.every((op) => op.deviceId === deviceId));
      if (
        state.invalidCursor &&
        !(body.afterSeq === "0" && body.operations.length === 0)
      ) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            code: "SYNC_CURSOR_INVALID",
            error: "账号记录已从备份恢复，请明确重新拉取后继续同步。",
          }),
        });
        return;
      }
      if (
        state.invalidCursor &&
        body.afterSeq === "0" &&
        body.operations.length === 0
      )
        state.invalidCursor = false;
      const acknowledgements = body.operations.map((op) => {
        const ack = server.apply(account, op, state);
        return { ...clone(ack), patch: undefined };
      });
      const after = Number(body.afterSeq || 0);
      const events = account.events.filter(
        (item) => Number(item.serverSeq) > after,
      );
      data = {
        acknowledgements,
        events: clone(events),
        upperSeq: String(account.events.length),
        lastSeq: String(account.events.length),
        hasMore: false,
        nextCursor: null,
        baselineVersion: account.baselineVersion,
        dayRule: "Asia/Shanghai",
      };
      if (state.holdSync) {
        state.held.push({ route, data: clone(data) });
        return;
      }
      if (state.failAfterApply) {
        state.failAfterApply = false;
        return route.abort("failed");
      }
    } else if (endpoint === "/auth/logout" && method === "POST") {
      state.authenticated = false;
      data = { ok: true };
    } else if (endpoint === "/auth/login" && method === "POST") {
      assert.equal(request.postDataJSON().username, "sync_b");
      state.owner = "b";
      state.authenticated = true;
      state.holdSync = false;
      data = {
        user: { id: owner("b"), username: "sync_b", role: "learner" },
        enabled: true,
        csrf: "fixture-csrf",
        capabilities: { learningSync: 1 },
      };
    } else {
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    if (
      ["POST", "PUT", "DELETE"].includes(method) &&
      endpoint?.startsWith("/learning")
    )
      assert.equal(request.headers()["x-csrf-token"], "fixture-csrf");
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  return state;
}
async function readLocal(page, id = "a") {
  return page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("zhixu-learning-v3-sync-owner-" + id, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = await new Promise((resolve, reject) => {
      const tx = db.transaction("state", "readonly");
      const values = {};
      for (const key of ["progress", "sync", "sync-backups"]) {
        const request = tx.objectStore("state").get(key);
        request.onsuccess = () => {
          values[key] = request.result;
        };
      }
      tx.oncomplete = () => resolve(values);
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return result;
  }, id);
}
async function enter(page) {
  await page.goto(url("/profile"));
  await panel(page).waitFor();
  await until(
    () => panel(page).innerText(),
    (text) =>
      /尚未接入|已接入账号同步|有记录|有记录需要|当前部署未开启同步/.test(text),
    "The sync panel loads",
  );
}
async function idle(page, id = "a") {
  return until(
    () => readLocal(page, id),
    (value) =>
      value.sync && value.sync.outbox.length === 0 && !value.sync.staging,
    "All local operations are acknowledged",
  );
}
async function sync(page) {
  const button = panel(page).getByRole("button", {
    name: "立即同步",
    exact: true,
  });
  await button.waitFor();
  await until(() => button.isEnabled(), Boolean, "Sync can be requested");
  await button.click();
  await until(() => button.isEnabled(), Boolean, "Sync finishes");
}
async function enroll(page, existing = false, id = "a") {
  await panel(page)
    .getByRole("button", { name: "接入跨端同步", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "接入跨端同步",
    exact: true,
  });
  await dialog.waitFor();
  await dialog
    .getByRole("button", {
      name: existing ? "备份后使用账号记录" : "备份后确认接入",
      exact: true,
    })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await idle(page, id);
}
async function practice(page) {
  await page.goto(
    url("/practice?mode=oral&question=" + encodeURIComponent(qid)),
  );
  await page.locator("#response").waitFor();
}
async function note(page, text) {
  await practice(page);
  if (
    await page
      .getByRole("button", { name: "提交并查看解析", exact: true })
      .count()
  ) {
    await page
      .locator("#response")
      .fill("独立回答，说明项目中的前提与处理流程。");
    await page
      .getByRole("button", { name: "提交并查看解析", exact: true })
      .click();
  }
  await page.getByRole("button", { name: /^我的笔记/ }).click();
  await page.locator("#practice-note").fill(text);
}
async function importFile(page, text) {
  await page.getByLabel("选择学习备份文件", { exact: true }).setInputFiles({
    name: "fixture-study-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(text),
  });
  await page
    .getByRole("button", { name: "确认导入并替换", exact: true })
    .click();
  await page
    .getByText(/备份已替换本机记录/)
    .first()
    .waitFor();
}

async function enrollmentAndBackup(page, state, server, width) {
  await enter(page);
  assert.equal(state.syncRequests.length, 0);
  assert.equal(state.baselinePosts.length, 0);
  await panel(page)
    .getByRole("button", { name: "接入跨端同步", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "接入跨端同步",
    exact: true,
  });
  await dialog
    .getByRole("radio", { name: "使用当前账号的本机记录", exact: true })
    .check();
  assert.equal(
    state.baselinePosts.length,
    0,
    "Choosing a baseline does not upload before confirmation",
  );
  await dialog
    .getByRole("button", { name: "备份后确认接入", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await idle(page);
  assert.equal(server.accounts.a.progress.xp, 70);
  assert.equal(state.baselinePosts.length, 1);
  let local = await readLocal(page);
  assert.ok(local["sync-backups"].length >= 1);
  assert.equal(
    JSON.parse(local["sync-backups"][0].data).progress.records[qid].note,
    "接入前的本机笔记",
  );
  assert.equal(local.progress.code["local-lab"], "本机代码草稿不得上传");
  await panel(page).locator("details summary").click();
  const downloading = page.waitForEvent("download");
  await panel(page).locator(".sync-backup-item").first().click();
  const download = await downloading;
  const file = path.join(output, `${engine}-${width}-automatic-backup.json`);
  await download.saveAs(file);
  const backup = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(backup).progress.xp, 70);
  await page.getByRole("button", { name: "15 题 / 天", exact: true }).click();
  await idle(page);
  assert.equal(server.accounts.a.progress.dailyGoal, 15);
  const postCount = state.syncRequests.length;
  await importFile(page, backup);
  local = await readLocal(page);
  assert.equal(local.progress.dailyGoal, 10);
  assert.equal(server.accounts.a.progress.dailyGoal, 15);
  assert.equal(
    state.syncRequests.length,
    postCount,
    "Restoring a backup changes only this device until the second confirmation",
  );
  await panel(page)
    .getByRole("button", { name: "提交可合并内容", exact: true })
    .click();
  await panel(page)
    .getByRole("button", { name: "提交可合并内容", exact: true })
    .waitFor({ state: "hidden" });
  await idle(page);
  assert.equal(server.accounts.a.progress.dailyGoal, 10);
  assert.equal(server.accounts.a.progress.xp, 70);
  assert.equal(server.appliedAttempts, 0);
  assert.ok(
    server.operations
      .filter((op) => op.source === "backup")
      .every((op) => op.confirmedImport === true),
  );
}
async function twoDeviceReplay(page, state, server, width, height, browser) {
  await enter(page);
  await idle(page);
  await practice(page);
  await until(
    () => readLocal(page),
    (value) =>
      value.progress.session?.questionIds[0] === qid &&
      value.sync.outbox.length === 0 &&
      !!server.accounts.a.devices[state.deviceId]?.session,
    "The initial practice queue is acknowledged before the network goes offline",
  );
  await page.context().setOffline(true);
  const calls = state.syncRequests.length;
  await page.locator("#response").fill("离线时独立作答，联网后重放同一操作。");
  await page
    .getByRole("button", { name: "提交并查看解析", exact: true })
    .click();
  await page.getByRole("button", { name: "基本掌握", exact: true }).click();
  await page.goto(url("/profile"));
  await panel(page)
    .getByText(/离线，修改保存在本机/)
    .waitFor();
  let local = await until(
    () => readLocal(page),
    (value) =>
      value.progress?.xp === 80 &&
      value.sync.outbox.some((item) => item.operation.type === "attempt"),
    "Offline grade and outbox finish saving to the device",
  );
  assert.equal(local.progress.xp, 80);
  assert.ok(
    local.sync.outbox.some((item) => item.operation.type === "attempt"),
  );
  assert.equal(state.syncRequests.length, calls);
  state.failAfterApply = true;
  await page.context().setOffline(false);
  await panel(page).getByRole("alert").waitFor();
  assert.equal(server.appliedAttempts, 1);
  await sync(page);
  await idle(page);
  local = await readLocal(page);
  assert.equal(local.progress.xp, 80);
  assert.equal(server.accounts.a.progress.xp, 80);
  assert.equal(
    Object.values(local.progress.activity).reduce(
      (sum, count) => sum + count,
      0,
    ),
    1,
  );
  const requests = state.syncRequests
    .flatMap((item) => item.operations)
    .filter((op) => op.type === "attempt");
  assert.ok(requests.length >= 2);
  assert.equal(
    new Set(requests.map((op) => op.opId)).size,
    1,
    "An uncertain attempt is replayed with the same immutable opId",
  );
  const secondContext = await browser.newContext({
    viewport: { width, height },
    serviceWorkers: "block",
    isMobile: width < 700,
    hasTouch: width < 700,
  });
  const secondPage = await secondContext.newPage();
  secondPage.setDefaultTimeout(10000);
  const secondState = await install(secondPage, server, {
    deviceId: "device-b",
    joined: false,
    local: progress(700, "第二台设备的旧本机笔记"),
  });
  try {
    await enter(secondPage);
    await enroll(secondPage, true);
    await idle(secondPage);
    let other = await readLocal(secondPage);
    assert.equal(
      other.progress.xp,
      80,
      "Existing local totals are not added to the account baseline",
    );
    assert.equal(other.progress.records[qid].attempts, 8);
    assert.equal(JSON.parse(other["sync-backups"][0].data).progress.xp, 700);
    await sync(secondPage);
    await secondPage.reload();
    await panel(secondPage).waitFor();
    await idle(secondPage);
    other = await readLocal(secondPage);
    assert.equal(other.progress.xp, 80);
    assert.equal(server.appliedAttempts, 1);
    assert.deepEqual(secondState.unexpected, []);
    assert.deepEqual(secondState.errors, []);
  } finally {
    await secondContext.close();
  }
  state.invalidCursor = true;
  await page.getByRole("button", { name: "15 题 / 天", exact: true }).click();
  await panel(page)
    .getByRole("button", { name: "从账号重新拉取", exact: true })
    .waitFor();
  const waiting = await readLocal(page),
    pending = waiting.sync.outbox.find(
      (item) =>
        item.operation.type === "field.set" && item.operation.field === "goal",
    );
  assert.ok(
    pending,
    "An invalid restored cursor retains the unsent local operation",
  );
  assert.equal(server.accounts.a.progress.dailyGoal, 10);
  const beforeRebuild = state.syncRequests.length;
  await panel(page)
    .getByRole("button", { name: "从账号重新拉取", exact: true })
    .click();
  await idle(page);
  await until(
    () => server.accounts.a.progress.dailyGoal,
    (value) => value === 15,
    "Explicit cursor recovery eventually replays the retained operation",
  );
  const rebuilt = state.syncRequests.slice(beforeRebuild);
  assert.equal(rebuilt[0].afterSeq, "0");
  assert.deepEqual(rebuilt[0].operations, []);
  assert.ok(
    rebuilt
      .slice(1)
      .some((request) =>
        request.operations.some((op) => op.opId === pending.operation.opId),
      ),
    "Rebuild replays the original immutable opId after pulling the account baseline",
  );
}
async function conflictAndRejected(page, state, server) {
  await enter(page);
  await idle(page);
  state.conflictNote = "另一台设备保存的笔记";
  await note(page, "当前设备尚未合并的笔记");
  await page.goto(url("/profile"));
  await panel(page)
    .getByRole("button", { name: "处理", exact: true })
    .first()
    .waitFor();
  await panel(page)
    .getByRole("button", { name: "处理", exact: true })
    .first()
    .click();
  let dialog = page.getByRole("dialog", { name: "合并学习记录", exact: true });
  await dialog.getByText("另一台设备保存的笔记", { exact: true }).waitFor();
  await dialog.getByText("当前设备尚未合并的笔记", { exact: true }).waitFor();
  await dialog
    .getByRole("button", { name: "使用账号内容", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await idle(page);
  assert.equal(
    (await readLocal(page)).progress.records[qid].note,
    "另一台设备保存的笔记",
  );
  state.conflictNote = "远端第二份笔记";
  await note(page, "本机第二份笔记");
  await page.goto(url("/profile"));
  await panel(page)
    .getByRole("button", { name: "处理", exact: true })
    .first()
    .click();
  dialog = page.getByRole("dialog", { name: "合并学习记录", exact: true });
  await dialog
    .getByRole("textbox", { name: "合并后的内容", exact: true })
    .fill("合并远端和本机后的完整笔记");
  await dialog
    .getByRole("button", { name: "保存合并结果", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await idle(page);
  assert.equal(
    server.accounts.a.progress.records[qid].note,
    "合并远端和本机后的完整笔记",
  );
  state.rejectNote = true;
  await note(page, "被拒绝后仍应保留的本机笔记");
  await page.goto(url("/profile"));
  await panel(page)
    .getByText(/合成拒绝/)
    .waitFor();
  const rejected = server.operations.findLast(
    (op) => op.type === "field.set" && op.field === "note",
  );
  await panel(page)
    .getByRole("button", { name: "处理", exact: true })
    .first()
    .click();
  dialog = page.getByRole("dialog", { name: "合并学习记录", exact: true });
  await dialog
    .getByRole("textbox", { name: "合并后的内容", exact: true })
    .fill("修正后重新提交的笔记");
  await dialog.getByRole("button", { name: "重试提交", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await idle(page);
  assert.equal(
    server.accounts.a.progress.records[qid].note,
    "修正后重新提交的笔记",
  );
  const retried = server.operations.findLast(
    (op) => op.type === "field.set" && op.field === "note",
  );
  assert.notEqual(retried.opId, rejected.opId);
  assert.equal(retried.resolvesOpId, undefined);
  const backups = (await readLocal(page))["sync-backups"];
  assert.ok(backups.length >= 3);
  assert.ok(
    backups.some(
      (item) =>
        JSON.parse(item.data).progress.records[qid]?.note ===
        "被拒绝后仍应保留的本机笔记",
    ),
    "The rejected text remains recoverable in a local backup after correction",
  );
}
async function deviceResumeAndAccountFence(page, state, server, width) {
  await enter(page);
  await idle(page);
  assert.equal(
    (await readLocal(page)).progress.session.title,
    "当前设备独立练习",
    "A remote queue never silently replaces the active local practice",
  );
  await panel(page)
    .getByRole("button", { name: "接续这份练习", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "接续设备练习",
    exact: true,
  });
  await dialog.getByRole("button", { name: "确认接续", exact: true }).click();
  await page.locator("#response").waitFor();
  let local = await readLocal(page);
  assert.equal(local.progress.session.id, "session-remote");
  assert.equal(local.progress.code["local-lab"], "本机代码草稿不得上传");
  assert.equal(server.accounts.a.devices.remote.session, null);
  assert.ok(
    local["sync-backups"].some(
      (item) =>
        JSON.parse(item.data).progress.session?.title === "当前设备独立练习",
    ),
  );
  await page.goto(url("/profile"));
  await idle(page);
  state.holdSync = true;
  // Returning to the profile may already have started an automatic sync.
  // Hold that response or trigger one as soon as the manual control is ready.
  const refresh = panel(page).getByRole("button", {
    name: "立即同步",
    exact: true,
  });
  await until(
    async () => {
      if (!state.held.length && (await refresh.count()))
        await refresh.evaluate((button) => {
          if (!button.disabled) button.click();
        });
      return state.held.length;
    },
    (n) => n > 0,
    "A previous account response remains in flight",
  );
  await page.goto(url("/ai"));
  await page
    .getByRole("textbox", { name: "给 AI 发送消息", exact: true })
    .waitFor();
  await openAiAccount(page);
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await page.getByLabel("用户名", { exact: true }).fill("sync_b");
  await page.getByLabel("密码", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page
    .getByRole("textbox", { name: "给 AI 发送消息", exact: true })
    .waitFor();
  await enter(page);
  await enroll(page, true, "b");
  await state.release();
  await pause(100);
  local = await readLocal(page, "b");
  assert.equal(local.progress.records[qid].note, "乙账号独立笔记");
  assert.equal(local.progress.xp, 20);
  const calls = state.requests.filter((item) =>
    item.endpoint?.startsWith("/learning"),
  ).length;
  state.supported = false;
  await page.reload();
  await panel(page).getByText("当前部署未开启同步", { exact: true }).waitFor();
  assert.equal(
    state.requests.filter((item) => item.endpoint?.startsWith("/learning"))
      .length,
    calls,
    "An older capability response does not call unsupported sync routes",
  );
}
async function geometry(page, state, server, width, height) {
  await enter(page);
  await panel(page)
    .getByRole("button", { name: "接入跨端同步", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "接入跨端同步",
    exact: true,
  });
  const action = dialog.getByRole("button", {
    name: "备份后确认接入",
    exact: true,
  });
  await action.scrollIntoViewIfNeeded();
  const box = await action.boundingBox();
  assert.ok(
    box && box.height >= 44 && box.y >= 0 && box.y + box.height <= height + 1,
  );
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement.textContent.trim()),
    "接入跨端同步",
  );
  assert.equal(state.baselinePosts.length, 0);
  await panel(page)
    .getByRole("button", { name: "接入跨端同步", exact: true })
    .click();
  await dialog
    .getByRole("radio", { name: "从空记录开始", exact: true })
    .check();
  await dialog
    .getByRole("button", { name: "备份后确认接入", exact: true })
    .click();
  await dialog.waitFor({ state: "hidden" });
  await idle(page);
  const cleared = await readLocal(page);
  assert.equal(cleared.progress.xp, 0);
  assert.equal(server.accounts.a.progress.xp, 0);
  assert.equal(
    JSON.parse(cleared["sync-backups"][0].data).progress.xp,
    70,
    "An explicit empty baseline keeps the old local data recoverable",
  );
}
(async () => {
  fs.mkdirSync(output, { recursive: true });
  assert.ok((await fetch(site.href)).ok);
  const browser = await (engine === "webkit" ? webkit : chromium).launch({
    headless: true,
    ...(engine === "chromium"
      ? {
          executablePath:
            process.env.CHROME_PATH ||
            (fs.existsSync(chrome) ? chrome : undefined),
        }
      : {}),
  });
  const results = [];
  try {
    const cases = [];
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ])
      for (const test of [
        {
          name: "explicit-baseline-backup-and-import-boundary",
          run: enrollmentAndBackup,
          fresh: true,
        },
        {
          name: "two-devices-offline-idempotent-attempt",
          run: twoDeviceReplay,
          joined: true,
        },
        {
          name: "note-cas-merge-and-rejected-retry",
          run: conflictAndRejected,
          joined: true,
        },
        {
          name: "device-resume-and-account-response-fence",
          run: deviceResumeAndAccountFence,
          joined: true,
          remoteSession: true,
          localSession: true,
        },
      ])
        cases.push({ ...test, viewport });
    for (const viewport of [
      { width: 768, height: 900 },
      { width: 390, height: 568 },
    ])
      cases.push({
        name: "sync-dialog-reachable-and-focus",
        run: geometry,
        fresh: true,
        viewport,
      });
    for (const test of cases.filter(
      (item) =>
        (!filter || item.name.includes(filter)) &&
        (!widthFilter || item.viewport.width === widthFilter),
    )) {
      const context = await browser.newContext({
        viewport: test.viewport,
        serviceWorkers: "block",
        isMobile: test.viewport.width < 700,
        hasTouch: test.viewport.width < 700,
        acceptDownloads: true,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const server = serverFixture(test),
        state = await install(page, server, test);
      try {
        await test.run(
          page,
          state,
          server,
          test.viewport.width,
          test.viewport.height,
          browser,
        );
        assert.deepEqual(state.unexpected, []);
        assert.deepEqual(state.errors, []);
        await page.screenshot({
          path: path.join(
            output,
            `${engine}-${test.viewport.width}x${test.viewport.height}-${test.name}.png`,
          ),
        });
        results.push({
          name: test.name,
          ...test.viewport,
          ok: true,
          syncRequests: state.syncRequests.length,
          appliedAttempts: server.appliedAttempts,
        });
        console.log(
          `PASS learning-sync ${engine} ${test.viewport.width} ${test.name}`,
        );
      } catch (error) {
        const screenshot = path.join(
          output,
          `${engine}-${test.viewport.width}x${test.viewport.height}-${test.name}-failure.png`,
        );
        await page.screenshot({ path: screenshot }).catch(() => {});
        results.push({
          name: test.name,
          ...test.viewport,
          ok: false,
          error: error.message,
          stack: error.stack,
          screenshot,
          requests: state.requests,
          unexpected: state.unexpected,
          pageErrors: state.errors,
        });
        process.exitCode = 1;
        console.log(
          `FAIL learning-sync ${engine} ${test.viewport.width} ${test.name}: ${error.message}`,
        );
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  assert.ok(results.length);
  const report = {
    ok: results.every((item) => item.ok),
    browser: engine,
    base: site.href,
    mockedApi: true,
    realAccountWrites: 0,
    modelCalls: 0,
    results,
  };
  fs.writeFileSync(
    path.join(
      output,
      `results-${engine}${filter || widthFilter ? "-filtered" : ""}.json`,
    ),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
