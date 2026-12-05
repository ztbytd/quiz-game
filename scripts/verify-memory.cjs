// Explicit memory UI acceptance. All account, history and task APIs are fixtures.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const bank = JSON.parse(
  fs.readFileSync(path.join(root, "src/data/bank.json"), "utf8"),
);
const site = new URL(process.env.BASE_URL || "http://127.0.0.1:4176/quiz/");
site.hash = site.search = "";
if (!site.pathname.endsWith("/")) site.pathname += "/";
const url = (route) => site.href + "#" + route;
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const filter =
  process.argv.find((arg) => arg.startsWith("--filter="))?.slice(9) || "";
const widthFilter = Number(
  process.argv.find((arg) => arg.startsWith("--width="))?.slice(8) || 0,
);
const output = path.join(root, "test-results", "memory");
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sections = [
  "goals",
  "facts",
  "constraints",
  "decisions",
  "corrections",
  "openQuestions",
  "assumptions",
];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const editor = (page) =>
  page.getByRole("textbox", { name: "给 AI 发送消息", exact: true });
const panel = (page) =>
  page.getByRole("dialog", { name: "对话记忆", exact: true });
const cid = (owner) => "memory-conversation-" + owner;
const mid = (owner, index) =>
  cid(owner) + "-message-" + String(index).padStart(3, "0");
const token = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const untoken = (value) =>
  JSON.parse(Buffer.from(value, "base64url").toString());
async function until(read, predicate, message, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await pause(25);
  } while (Date.now() < deadline);
  assert.ok(predicate(value), message);
  return value;
}
function summaryFor(owner) {
  const texts = {
    goals: "解释上传任务如何恢复，并练习项目追问。",
    facts: "当前项目使用 React，前一期使用 Vue3。",
    constraints: "需要断点续传，并限制并发请求数量。",
    decisions: "使用稳定任务标识查询服务端合并状态。",
    corrections: "用户已纠正：当前版本采用 React。",
    openQuestions: "还需要核实失败分片如何重试。",
    assumptions: "模型提出可以考虑独立上传任务队列，尚未确认。",
  };
  return Object.fromEntries(
    sections.map((key) => [
      key,
      [
        {
          text: texts[key],
          sources: [
            {
              messageId: mid(
                owner,
                key === "facts" || key === "corrections" ? 9 : 1,
              ),
              quote:
                key === "facts" || key === "corrections"
                  ? "当前版本采用 React"
                  : "上传需要断点续传",
            },
          ],
        },
      ],
    ]),
  );
}
function emptyMemory(owner, summary = null) {
  return {
    conversationId: cid(owner),
    version: 1,
    enabled: true,
    autoEnabled: false,
    automaticNotice: null,
    fixedBackground: "",
    summary,
    summaryOrigin: summary ? "model" : null,
    coveredThrough: summary ? "40" : null,
    updatedAt: summary ? "2026-12-05T00:00:00Z" : null,
    latestRun: null,
    inputByteLimit: 49152,
  };
}
async function fixture(page, options = {}) {
  const state = {
    owner: "a",
    authenticated: true,
    memoryCapability: true,
    records: {
      a: emptyMemory("a", options.summary ? summaryFor("a") : null),
      b: emptyMemory("b"),
    },
    estimates: new Map(),
    memoryRun: null,
    chatRun: options.chatActive
      ? {
          id: "fixture-chat-run",
          conversation_id: cid("a"),
          kind: "chat",
          status: "running",
          output: { text: "正在检查已有项目讨论。" },
          fence: 1,
        }
      : null,
    buildFailure: "",
    holdOwner: "",
    held: [],
    requests: [],
    unexpected: [],
    errors: [],
    calls: {
      reads: 0,
      saves: 0,
      estimates: 0,
      builds: 0,
      deletes: 0,
      cancels: 0,
      chatCancels: 0,
      chatMessages: 0,
    },
  };
  state.records.b.fixedBackground = "乙账号独立背景";
  const conversations = Object.fromEntries(
    ["a", "b"].map((owner) => [
      owner,
      {
        id: cid(owner),
        title: owner === "a" ? "上传项目复盘" : "乙账号会话",
        mode: "chat",
        context: {},
        updated_at: "2026-12-05T00:00:00Z",
      },
    ]),
  );
  const messages = Object.fromEntries(
    ["a", "b"].map((owner) => [
      owner,
      Array.from({ length: 60 }, (_, index) => ({
        id: mid(owner, index + 1),
        role: index % 2 ? "assistant" : "user",
        sequence: String(index + 1),
        text:
          index === 0
            ? "我在做文档协作平台，上传需要断点续传。"
            : index === 8
              ? "补充纠正：当前版本采用 React，Vue3 是前一期。"
              : `第${index + 1}条项目讨论：` +
                "先验证任务状态，再处理并发和失败恢复。".repeat(
                  index % 2 ? 5 : 2,
                ),
        createdAt: new Date(Date.UTC(2026, 11, 5, 0, 0, index)).toISOString(),
      })),
    ]),
  );
  const identity = () => ({
    user: {
      id: "memory-owner-" + state.owner,
      username: "memory_" + state.owner,
      role: "learner",
    },
    csrf: "csrf-" + state.owner,
    enabled: true,
    capabilities: {
      conversationHistory: 1,
      ...(state.memoryCapability ? { conversationMemory: 1 } : {}),
    },
  });
  const readMemory = (owner) => ({
    ...structuredClone(state.records[owner]),
    latestRun:
      state.memoryRun?.conversation_id === cid(owner)
        ? structuredClone(state.memoryRun)
        : null,
  });
  state.readMemory = readMemory;
  state.finishMemory = async (status = "succeeded", error = "") => {
    assert.ok(
      state.memoryRun,
      "A fixture memory run must exist before finishing",
    );
    const owner = state.memoryRun.conversation_id === cid("a") ? "a" : "b";
    if (status === "succeeded") {
      state.records[owner] = {
        ...state.records[owner],
        version: state.records[owner].version + 1,
        summary: summaryFor(owner),
        summaryOrigin: "model",
        coveredThrough: "40",
        updatedAt: "2026-12-05T00:01:00Z",
      };
    }
    state.memoryRun = {
      ...state.memoryRun,
      status,
      error,
      output:
        status === "succeeded"
          ? {
              memory: {
                version: state.records[owner].version,
                coveredThrough: "40",
                coveredMessageCount: 40,
              },
            }
          : {},
      updated_at: "2026-12-05T00:01:00Z",
    };
    await state.publishMemory();
  };
  state.publishMemory = async () => {
    await page.evaluate((run) => {
      for (const source of window.__memoryFixtureStreams)
        if (
          source.readyState !== 2 &&
          source.url.includes("/runs/" + run.id + "/")
        )
          source.dispatchEvent(
            new MessageEvent("snapshot", { data: JSON.stringify(run) }),
          );
    }, state.memoryRun);
  };
  state.releaseHeld = async () => {
    const held = state.held.splice(0);
    for (const item of held)
      await item.route
        .fulfill({
          contentType: "application/json",
          body: JSON.stringify(item.data),
        })
        .catch((error) => {
          // Only a deliberately held, aborted request may finish after its component exits.
          if (
            !/Target.*closed|Invalid Interception|already handled|interception.*not found|canceled|cancelled|aborted/i.test(
              error.message,
            )
          )
            throw error;
        });
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
  await page.addInitScript(() => {
    window.__memoryFixtureStreams = [];
    window.EventSource = class extends EventTarget {
      constructor(value) {
        super();
        this.url = new URL(value, location.href).href;
        this.readyState = 0;
        window.__memoryFixtureStreams.push(this);
        setTimeout(() => {
          if (this.readyState !== 2) {
            this.readyState = 1;
            this.onopen?.(new Event("open"));
          }
        }, 0);
      }
      close() {
        this.readyState = 2;
      }
    };
  });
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
    state.requests.push({ method, endpoint, owner: state.owner });
    let data,
      status = 200;
    const body = () => request.postDataJSON();
    if (endpoint === "/content/manifest" && method === "GET")
      data = { release: "1", schemaVersion: 1, bank };
    else if (endpoint === "/me" && method === "GET") {
      status = state.authenticated ? 200 : 401;
      data = state.authenticated ? identity() : { error: "请先登录" };
    } else if (endpoint === "/auth/logout" && method === "POST") {
      state.authenticated = false;
      data = { ok: true };
    } else if (endpoint === "/auth/login" && method === "POST") {
      assert.equal(body().username, "memory_b");
      state.owner = "b";
      state.authenticated = true;
      data = identity();
    } else if (endpoint === "/usage" && method === "GET")
      data = {
        consumed: 0,
        reserved: state.memoryRun?.status === "queued" ? 12000 : 0,
        limit: 300000,
      };
    else if (
      ["/my/questions", "/runs", "/notes"].includes(endpoint) &&
      method === "GET"
    )
      data = { items: [] };
    else if (endpoint === "/conversations" && method === "GET")
      data = {
        items: [conversations[state.owner]],
        hasMore: false,
        nextCursor: null,
        listRevision: "1",
        generation: "memory-fixture-generation",
      };
    else if (
      /^\/conversations\/[^/]+\/messages$/.test(endpoint || "") &&
      method === "GET"
    ) {
      const owner = endpoint.split("/")[2] === cid("a") ? "a" : "b",
        all = messages[owner],
        limit = Number(parsed.searchParams.get("limit") || 40);
      let start = Math.max(0, all.length - limit);
      if (parsed.searchParams.has("around"))
        start = Math.max(
          0,
          all.findIndex(
            (item) => item.id === parsed.searchParams.get("around"),
          ) - Math.floor(limit / 2),
        );
      if (parsed.searchParams.has("before"))
        start = Math.max(
          0,
          Number(untoken(parsed.searchParams.get("before")).sequence) -
            1 -
            limit,
        );
      if (parsed.searchParams.has("after"))
        start = Number(untoken(parsed.searchParams.get("after")).sequence);
      const selected = all.slice(start, start + limit),
        end = start + selected.length;
      data = {
        conversation: conversations[owner],
        messages: selected,
        runs:
          state.chatRun?.conversation_id === cid(owner) ? [state.chatRun] : [],
        previousCursor: start
          ? token({ sequence: selected[0].sequence })
          : null,
        nextCursor:
          end < all.length
            ? token({ sequence: selected.at(-1).sequence })
            : null,
        hasOlder: start > 0,
        hasNewer: end < all.length,
      };
    } else if (
      /^\/conversations\/[^/]+$/.test(endpoint || "") &&
      method === "GET"
    )
      data = {
        conversation: conversations[state.owner],
        messages: messages[state.owner],
        runs: [],
      };
    else if (/^\/conversations\/[^/]+\/memory$/.test(endpoint || "")) {
      const owner = endpoint.split("/")[2] === cid("a") ? "a" : "b";
      assert.equal(
        owner,
        state.owner,
        "Memory requests must stay with their authenticated account",
      );
      if (method === "GET") {
        state.calls.reads++;
        data = readMemory(owner);
        if (state.holdOwner === owner) {
          state.held.push({ route, data: structuredClone(data) });
          return;
        }
      } else if (["PUT", "DELETE"].includes(method)) {
        assert.equal(request.headers()["x-csrf-token"], "csrf-" + owner);
        const value = body();
        if (value.version !== state.records[owner].version) {
          status = 409;
          data = {
            code: "MEMORY_VERSION_CONFLICT",
            error: "记忆已在其他位置更新，请刷新后保存",
          };
        } else if (method === "PUT") {
          state.calls.saves++;
          state.records[owner] = {
            ...state.records[owner],
            ...value,
            version: value.version + 1,
            updatedAt: "2026-12-05T00:02:00Z",
            ...(Object.hasOwn(value, "summary")
              ? { summaryOrigin: "user" }
              : {}),
          };
          data = readMemory(owner);
        } else {
          state.calls.deletes++;
          state.records[owner] = {
            ...emptyMemory(owner),
            version: value.version + 1,
            enabled: false,
          };
          data = readMemory(owner);
        }
      }
    } else if (
      /^\/conversations\/[^/]+\/memory\/estimate$/.test(endpoint || "") &&
      method === "POST"
    ) {
      state.calls.estimates++;
      assert.equal(body().version, state.records[state.owner].version);
      const estimate = {
        id: "memory-estimate-" + state.calls.estimates,
        version: state.records[state.owner].version,
        requestedThrough: "60",
        coveredThrough: "40",
        coveredMessageCount: 40,
        remainingMessageCount: 20,
        callCount: 2,
        maxCalls: 2,
        maxOutputTokens: 1200,
        inputBytes: 9000,
        estimatedTokens: 12000,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        model: "fixture-memory-model",
        complete: false,
        warnings: ["本次覆盖40条，剩余20条可继续整理。"],
      };
      state.estimates.set(estimate.id, estimate);
      data = estimate;
    } else if (
      /^\/conversations\/[^/]+\/memory\/build$/.test(endpoint || "") &&
      method === "POST"
    ) {
      state.calls.builds++;
      const value = body();
      assert.ok(value.key && state.estimates.has(value.estimateId));
      assert.equal(value.version, state.records[state.owner].version);
      if (state.buildFailure) {
        status = 409;
        data = {
          code: state.buildFailure,
          error: "模型配置已变化，请重新预估",
        };
        state.buildFailure = "";
      } else {
        state.memoryRun = {
          id: "fixture-memory-run-" + state.calls.builds,
          owner: "memory-owner-" + state.owner,
          conversation_id: cid(state.owner),
          kind: "memory",
          status: "queued",
          output: {},
          input: { estimateId: value.estimateId },
          fence: 1,
          key: value.key,
        };
        data = state.memoryRun;
      }
    } else if (
      /^\/runs\/fixture-memory-run-[^/]+\/cancel$/.test(endpoint || "") &&
      method === "POST"
    ) {
      state.calls.cancels++;
      state.memoryRun = {
        ...state.memoryRun,
        status: "canceled",
        error: "已取消整理",
      };
      data = state.memoryRun;
    } else if (
      /^\/runs\/fixture-memory-run-[^/]+$/.test(endpoint || "") &&
      method === "GET"
    )
      data = state.memoryRun;
    else if (
      endpoint === "/runs/fixture-chat-run/cancel" &&
      method === "POST"
    ) {
      state.calls.chatCancels++;
      state.chatRun = { ...state.chatRun, status: "canceled" };
      data = state.chatRun;
    } else if (endpoint === "/runs/fixture-chat-run" && method === "GET")
      data = state.chatRun;
    if (!data) {
      if (method === "POST" && /\/messages$/.test(endpoint || ""))
        state.calls.chatMessages++;
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  return state;
}
async function enter(page, owner = "a") {
  await page.goto(url("/ai/" + cid(owner)));
  await editor(page).waitFor();
}
async function openMemory(page) {
  await page.getByRole("button", { name: "对话记忆", exact: true }).click();
  await panel(page).waitFor();
  return panel(page);
}
async function closeMemory(page) {
  await panel(page)
    .getByRole("button", { name: "关闭对话记忆", exact: true })
    .click();
  await panel(page).waitFor({ state: "hidden" });
}
async function openAccount(page, width) {
  const trigger = page.getByRole("button", { name: "账号与额度", exact: true });
  if (!(await trigger.isVisible()))
    await page
      .getByRole("button", { name: "打开会话列表", exact: true })
      .click();
  await trigger.click();
}
async function backgroundOnly(page, state, width) {
  await enter(page);
  const draft = "保存背景时保留当前草稿。".repeat(30);
  await editor(page).fill(draft);
  const dialog = await openMemory(page);
  const text = "文档协作项目，React，上传需要断点续传。";
  await dialog
    .getByRole("textbox", { name: "固定背景", exact: true })
    .fill(text);
  await dialog.getByRole("button", { name: "保存背景", exact: true }).click();
  await until(
    () => state.records.a.fixedBackground,
    (value) => value === text,
    "Fixed background saves to the current account",
  );
  assert.equal(state.calls.builds, 0);
  assert.equal(state.calls.estimates, 0);
  const automatic = dialog.getByRole("checkbox", {
    name: "自动整理记忆",
    exact: true,
  });
  assert.equal(await automatic.isChecked(), false);
  await automatic.check();
  await until(
    () => state.records.a.autoEnabled,
    (value) => value === true,
    "Automatic memory requires explicit consent",
  );
  await dialog.getByText(/实际输入达到预算的80%/).waitFor();
  assert.equal(state.calls.builds, 0);
  await automatic.uncheck();
  await until(
    () => state.records.a.autoEnabled,
    (value) => value === false,
    "Automation can be switched off without a model call",
  );
  assert.equal(
    await dialog
      .getByRole("button", { name: "预估整理", exact: true })
      .isDisabled(),
    true,
    "A running ordinary chat keeps the memory workflow separate",
  );
  await closeMemory(page);
  assert.equal(await editor(page).inputValue(), draft);
  assert.equal(
    state.calls.chatCancels,
    0,
    "Closing memory must not cancel the ordinary chat",
  );
  assert.equal(
    await page
      .getByRole("button", { name: "停止回复", exact: true })
      .isVisible(),
    true,
  );
  await page.waitForLoadState("networkidle");
  await page.reload();
  await editor(page).waitFor();
  await openMemory(page);
  assert.equal(
    await panel(page)
      .getByRole("textbox", { name: "固定背景", exact: true })
      .inputValue(),
    text,
  );
  assert.equal(state.calls.builds, 0);
}
async function explicitBuild(page, state, width) {
  await enter(page);
  const draft = "整理记忆不发送这份待编辑的草稿。".repeat(25);
  await editor(page).fill(draft);
  const dialog = await openMemory(page);
  await dialog.getByRole("button", { name: "预估整理", exact: true }).click();
  await dialog.getByRole("button", { name: "开始整理", exact: true }).waitFor();
  assert.equal(
    state.calls.builds,
    0,
    "An estimate must not start a model task",
  );
  const preview = await dialog
    .locator(".memory-estimate dl > div")
    .allTextContents();
  assert.deepEqual(
    preview.map((row) => row.replace(/[,\s]/g, "")),
    [
      "整理范围本次40条消息",
      "未纳入20条消息",
      "模型调用2次，最多2次",
      "预留用量（估算）12000tokens",
      "输入预算8.8KiB",
      "模型fixture-memory-model",
    ],
    "The estimate explains its bounded range, at most two calls and reserved budget",
  );
  state.buildFailure = "PROVIDER_CHANGED";
  await dialog.getByRole("button", { name: "开始整理", exact: true }).click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: "模型配置已变化" })
    .waitFor();
  const counts = { ...state.calls };
  await pause(250);
  assert.equal(
    state.calls.estimates,
    counts.estimates,
    "A stale provider does not silently re-estimate",
  );
  assert.equal(
    state.calls.builds,
    counts.builds,
    "A stale provider does not silently retry the task",
  );
  await dialog.getByRole("button", { name: "预估整理", exact: true }).click();
  await until(
    () => state.calls.estimates,
    (n) => n === 2,
    "The user explicitly obtains a fresh estimate",
  );
  await dialog.getByRole("button", { name: "开始整理", exact: true }).click();
  await dialog.getByRole("button", { name: "取消整理", exact: true }).waitFor();
  assert.equal(
    await page.locator('textarea[aria-label="给 AI 发送消息"]').isDisabled(),
    true,
    "The memory task blocks an ordinary send without taking over chat state",
  );
  assert.equal(await page.locator('button[aria-label="停止回复"]').count(), 0);
  state.memoryRun = {
    ...state.memoryRun,
    status: "running",
    output: { memoryProgress: { completedCalls: 1, totalCalls: 2 } },
  };
  await state.publishMemory();
  await dialog.getByText("1/2 个整理步骤已完成", { exact: true }).waitFor();
  await closeMemory(page);
  assert.equal(await editor(page).isDisabled(), true);
  assert.equal(await editor(page).inputValue(), draft);
  assert.equal(
    state.calls.cancels,
    0,
    "Closing the memory panel keeps its task running",
  );
  await openMemory(page);
  await dialog.getByText("1/2 个整理步骤已完成", { exact: true }).waitFor();
  await state.finishMemory();
  await dialog
    .getByText("当前项目使用 React，前一期使用 Vue3。", { exact: true })
    .waitFor();
  assert.equal(state.records.a.coveredThrough, "40");
  assert.equal(state.calls.builds, 2);
  await closeMemory(page);
  assert.equal(await editor(page).inputValue(), draft);
  assert.equal(await editor(page).isEnabled(), true);
  const dimensions = await editor(page).evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    scroll: el.scrollHeight,
  }));
  assert.ok(
    dimensions.height >= 170,
    "A long draft keeps its expanded composer after memory closes",
  );
  await openMemory(page);
  const backgroundDraft = "查看来源前尚未保存的项目补充";
  await panel(page)
    .getByRole("textbox", { name: "固定背景", exact: true })
    .fill(backgroundDraft);
  await panel(page)
    .getByRole("button", { name: "查看来源消息", exact: true })
    .first()
    .click();
  const target = page.locator(`[data-message-id="${mid("a", 1)}"]`);
  await target.waitFor();
  await until(
    () => target.getAttribute("class"),
    (value) => value.includes("ai-message-highlight"),
    "A memory source opens and highlights the original A1 message",
  );
  assert.equal(await panel(page).isVisible(), false);
  assert.equal(await editor(page).inputValue(), draft);
  await openMemory(page);
  assert.equal(
    await panel(page)
      .getByRole("textbox", { name: "固定背景", exact: true })
      .inputValue(),
    backgroundDraft,
    "Opening a source in the same conversation retains an unsaved background draft",
  );
  assert.equal(
    state.calls.saves,
    0,
    "Source navigation never saves an unfinished background",
  );
}
async function editingConflictAndClear(page, state, width) {
  await enter(page);
  const dialog = await openMemory(page);
  await dialog.getByRole("button", { name: "编辑摘要", exact: true }).click();
  await dialog
    .getByRole("textbox", { name: "目标第1项", exact: true })
    .fill("用户修正后的学习目标");
  await dialog.getByRole("button", { name: "保存摘要", exact: true }).click();
  await until(
    () => state.records.a.summary.goals[0].text,
    (value) => value === "用户修正后的学习目标",
    "The summary is editable without a model call",
  );
  await dialog
    .getByRole("checkbox", { name: "启用对话记忆", exact: true })
    .uncheck();
  await until(
    () => state.records.a.enabled,
    (value) => value === false,
    "Memory can be disabled while retaining the summary",
  );
  assert.ok(state.records.a.summary);
  state.records.a.version++;
  state.records.a.fixedBackground = "另一处保存的服务器背景";
  const draft = "冲突时保留我的背景编辑草稿";
  await dialog
    .getByRole("textbox", { name: "固定背景", exact: true })
    .fill(draft);
  await dialog.getByRole("button", { name: "保存背景", exact: true }).click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: "记忆已在其他页面更新" })
    .waitFor();
  assert.equal(
    await dialog
      .getByRole("textbox", { name: "固定背景", exact: true })
      .inputValue(),
    draft,
  );
  assert.equal(state.records.a.fixedBackground, "另一处保存的服务器背景");
  await dialog
    .getByRole("button", { name: "刷新记忆", exact: true })
    .first()
    .click();
  assert.equal(
    await dialog
      .getByRole("textbox", { name: "固定背景", exact: true })
      .inputValue(),
    draft,
    "Refreshing the base version keeps the user's unsaved text",
  );
  await dialog.getByRole("button", { name: "保存背景", exact: true }).click();
  await until(
    () => state.records.a.fixedBackground,
    (value) => value === draft,
    "The retained draft can be explicitly saved against the fresh version",
  );
  await closeMemory(page);
  state.memoryRun = {
    id: "fixture-memory-run-restored",
    conversation_id: cid("a"),
    kind: "memory",
    status: "queued",
    output: {},
    fence: 1,
  };
  await openMemory(page);
  await panel(page)
    .getByRole("button", { name: "刷新记忆", exact: true })
    .first()
    .click();
  await panel(page)
    .getByRole("button", { name: "取消整理", exact: true })
    .click();
  await until(
    () => state.calls.cancels,
    (n) => n === 1,
    "A restored memory task can be canceled explicitly",
  );
  assert.equal(state.records.a.summary.goals[0].text, "用户修正后的学习目标");
  assert.equal(state.calls.builds, 0);
  await closeMemory(page);
  state.records.a.version++;
  state.records.a.summary.goals[0].text = "远端最新摘要不能被旧整理覆盖";
  state.memoryRun = {
    id: "fixture-memory-run-conflict",
    conversation_id: cid("a"),
    kind: "memory",
    status: "queued",
    output: {},
    fence: 1,
  };
  await openMemory(page);
  await panel(page)
    .getByRole("button", { name: "刷新记忆", exact: true })
    .first()
    .click();
  await panel(page)
    .getByRole("button", { name: "取消整理", exact: true })
    .waitFor();
  await state.finishMemory("failed", "记忆版本已变化，旧整理结果未应用");
  await panel(page)
    .getByText("远端最新摘要不能被旧整理覆盖", { exact: true })
    .waitFor();
  assert.equal(
    state.records.a.summary.goals[0].text,
    "远端最新摘要不能被旧整理覆盖",
  );
  assert.equal(
    state.calls.builds,
    0,
    "A conflicting restored task must not start another model task",
  );
  await panel(page)
    .getByRole("button", { name: "删除记忆", exact: true })
    .click();
  await page.getByRole("button", { name: "确认删除记忆", exact: true }).click();
  await until(
    () => state.calls.deletes,
    (n) => n === 1,
    "Deleting memory is a separate explicit operation",
  );
  assert.equal(state.records.a.summary, null);
  assert.equal(state.records.a.fixedBackground, "");
  assert.equal(
    state.calls.builds,
    0,
    "Editing, disabling and deleting memory never starts a model task",
  );
  await closeMemory(page);
  assert.equal(
    await page.locator(".ai-message[data-message-id]").count(),
    40,
    "Memory deletion keeps the chat messages",
  );
}
async function accountIsolationAndLegacy(page, state, width) {
  state.records.a.fixedBackground = "甲账号不能泄露的私有背景";
  state.holdOwner = "a";
  await enter(page);
  await openMemory(page);
  await until(
    () => state.held.length,
    (n) => n > 0,
    "The old account's memory request is held in flight",
  );
  await closeMemory(page);
  await openAccount(page, width);
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await page.getByLabel("用户名", { exact: true }).fill("memory_b");
  await page.getByLabel("密码", { exact: true }).fill("fixture-password-b");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await editor(page).waitFor();
  await page.goto(url("/ai/" + cid("b")));
  await until(
    () => page.locator(".ai-header > strong").innerText(),
    (value) => value === "乙账号会话",
    "The new account opens its own conversation",
  );
  await openMemory(page);
  await until(
    () =>
      panel(page)
        .getByRole("textbox", { name: "固定背景", exact: true })
        .inputValue(),
    (value) => value === "乙账号独立背景",
    "The new account receives its own memory",
  );
  await state.releaseHeld();
  await pause(100);
  assert.equal(
    await panel(page)
      .getByRole("textbox", { name: "固定背景", exact: true })
      .inputValue(),
    "乙账号独立背景",
  );
  assert.equal(
    (await panel(page).innerText()).includes("甲账号不能泄露的私有背景"),
    false,
  );
  await closeMemory(page);
  await page.waitForLoadState("networkidle");
  const reads = state.calls.reads;
  state.memoryCapability = false;
  await page.reload();
  await editor(page).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "对话记忆", exact: true }).count(),
    0,
    "An older capability response has no unusable memory entry",
  );
  assert.equal(
    state.calls.reads,
    reads,
    "Legacy mode never calls an unsupported memory API",
  );
}
async function geometry(page, state, width, height) {
  state.records.a.fixedBackground = "这是需要保留的项目背景。".repeat(70);
  for (const key of sections)
    state.records.a.summary[key].push(
      ...Array.from({ length: 5 }, (_, i) => ({
        text:
          `第${i + 1}项长资料：` +
          "项目中的条件、约束与待核实事项应明确表达。".repeat(5),
        sources: [{ messageId: mid("a", 1), quote: "上传需要断点续传" }],
      })),
    );
  await enter(page);
  const dialog = await openMemory(page);
  const size = await dialog.boundingBox();
  assert.ok(size && size.width <= width + 1);
  const close = dialog.getByRole("button", {
    name: "关闭对话记忆",
    exact: true,
  });
  assert.equal(await close.isVisible(), true);
  await dialog
    .getByRole("button", { name: "保存背景", exact: true })
    .scrollIntoViewIfNeeded();
  const saveSize = await dialog
    .getByRole("button", { name: "保存背景", exact: true })
    .boundingBox();
  assert.ok(
    saveSize &&
      saveSize.height >= 40 &&
      saveSize.y >= 0 &&
      saveSize.y + saveSize.height <= height + 1,
    `The background action stays reachable with a usable target: ${JSON.stringify(saveSize)}`,
  );
  await dialog
    .getByRole("button", { name: "查看来源消息", exact: true })
    .last()
    .scrollIntoViewIfNeeded();
  const viewport = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    viewport: innerWidth,
    overflow: document.body.style.overflow,
  }));
  assert.ok(viewport.width <= viewport.viewport + 1);
  assert.equal(viewport.overflow, "hidden");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(
    await page.evaluate(() => ({
      tag: document.activeElement.tagName,
      label: document.activeElement.getAttribute("aria-label"),
    })),
    { tag: "BUTTON", label: "对话记忆" },
  );
  assert.equal(await page.evaluate(() => document.body.style.overflow), "");
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  assert.ok(
    (await fetch(site.href, { signal: AbortSignal.timeout(8000) })).ok,
    "Preview must be ready",
  );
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
          name: "fixed-background-keeps-chat-and-draft",
          run: backgroundOnly,
          chatActive: true,
        },
        {
          name: "explicit-estimate-build-and-source-location",
          run: explicitBuild,
        },
        {
          name: "editing-conflict-cancel-and-delete",
          run: editingConflictAndClear,
          summary: true,
        },
        {
          name: "account-isolation-and-legacy-capability",
          run: accountIsolationAndLegacy,
        },
      ])
        cases.push({ ...test, viewport });
    for (const viewport of [
      { width: 768, height: 900 },
      { width: 390, height: 568 },
    ])
      cases.push({
        name: "memory-panel-long-content-and-focus",
        run: geometry,
        summary: true,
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
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const state = await fixture(page, test);
      try {
        await test.run(page, state, test.viewport.width, test.viewport.height);
        assert.deepEqual(state.unexpected, []);
        assert.deepEqual(state.errors, []);
        assert.equal(
          state.calls.chatMessages,
          0,
          "Memory actions never submit the pending chat draft",
        );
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
          calls: state.calls,
        });
        console.log(
          `PASS memory ${engine} ${test.viewport.width}x${test.viewport.height} ${test.name}`,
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
          calls: state.calls,
          unexpected: state.unexpected,
          pageErrors: state.errors,
          requests: state.requests,
        });
        console.log(
          `FAIL memory ${engine} ${test.viewport.width}x${test.viewport.height} ${test.name}: ${error.message}`,
        );
        process.exitCode = 1;
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  assert.ok(results.length, "Filter must select a memory case");
  const report = {
    ok: results.every((item) => item.ok),
    browser: engine,
    base: site.href,
    filter,
    mockedApi: true,
    syntheticRunSnapshots: true,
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
