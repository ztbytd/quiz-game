// A1 UI acceptance: every API uses synthetic account data; no real model is called.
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
const selectedWidth = Number(
  process.argv.find((arg) => arg.startsWith("--width="))?.slice(8) || 0,
);
const output = path.join(root, "test-results", "history-search");
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const bodyWord = "预算%_\\锁";
const mainId = "history-150";
const editor = (page) =>
  page.getByRole("textbox", { name: "给 AI 发送消息", exact: true });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
const token = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const untoken = (value) =>
  JSON.parse(Buffer.from(value, "base64url").toString());
const conversationId = (index) => "history-" + String(index).padStart(3, "0");
const messageId = (index) =>
  mainId + "-message-" + String(index).padStart(3, "0");

async function fixture(page) {
  const conversations = Array.from({ length: 150 }, (_, index) => ({
    id: conversationId(index + 1),
    title:
      index === 0
        ? "旧词项目"
        : index === 1
          ? "新词项目"
          : `历史会话${String(index + 1).padStart(3, "0")}`,
    mode: "chat",
    context: {},
    updated_at: new Date(
      Date.UTC(2026, 11, 5, 0, 0, 150 - index),
    ).toISOString(),
  }));
  const messages = Array.from({ length: 160 }, (_, index) => ({
    id: messageId(index + 1),
    role: index % 2 ? "assistant" : "user",
    text:
      `消息${String(index + 1).padStart(3, "0")}：` +
      (index === 31
        ? `正文唯一线索 ${bodyWord}，应搜索到超过100条之外的讨论。`
        : "事件循环、并发请求和界面状态应分别处理。".repeat(index % 2 ? 6 : 2)),
    result: null,
    sequence: String(index + 1),
    createdAt: new Date(Date.UTC(2026, 11, 5, 0, 0, index)).toISOString(),
  }));
  const state = {
    conversations,
    messages,
    capabilities: true,
    revision: 1,
    requests: [],
    errors: [],
    unexpected: [],
    legacyDetails: 0,
    failQuery: "",
    delayQuery: "",
    delayMs: 800,
    delayStarted: false,
    changeOnNextPage: false,
    run: undefined,
    missingIds: new Set(),
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
  await page.addInitScript(() => {
    window.__historyFixtureStreams = [];
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        this.readyState = 0;
        window.__historyFixtureStreams.push(this);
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
  const messagesFor = (id) =>
    id === mainId
      ? state.messages
      : [
          {
            id: id + "-one",
            role: "assistant",
            text: "一条用于切换验证的历史消息。",
            sequence: "1",
            createdAt: "2026-12-05T00:00:00Z",
          },
        ];
  const runList = (id) =>
    state.run?.conversation_id === id ? [state.run] : [];
  const messagePage = (id, params) => {
    const all = messagesFor(id),
      limit = Number(params.get("limit") || 40);
    let start = Math.max(0, all.length - limit);
    if (params.has("around"))
      start = Math.max(
        0,
        all.findIndex((item) => item.id === params.get("around")) -
          Math.floor(limit / 2),
      );
    if (params.has("before"))
      start = Math.max(
        0,
        all.findIndex(
          (item) => item.sequence === untoken(params.get("before")).sequence,
        ) - limit,
      );
    if (params.has("after"))
      start =
        all.findIndex(
          (item) => item.sequence === untoken(params.get("after")).sequence,
        ) + 1;
    let end = Math.min(all.length, start + limit);
    if (params.has("before"))
      end = all.findIndex(
        (item) => item.sequence === untoken(params.get("before")).sequence,
      );
    const selected = all.slice(start, end);
    return {
      conversation: conversations.find((item) => item.id === id),
      messages: selected,
      runs: runList(id),
      previousCursor:
        start > 0 && selected.length
          ? token({ sequence: selected[0].sequence })
          : null,
      nextCursor:
        end < all.length && selected.length
          ? token({ sequence: selected.at(-1).sequence })
          : null,
      hasOlder: start > 0,
      hasNewer: end < all.length,
    };
  };
  await page.route("**/*", async (route) => {
    const request = route.request(),
      parsed = new URL(request.url());
    const endpoint = parsed.pathname.match(/\/api\/v1(\/.*)$/)?.[1];
    const method = request.method();
    if (
      !endpoint &&
      parsed.origin === site.origin &&
      ["GET", "HEAD"].includes(method)
    )
      return route.continue();
    state.requests.push({
      method,
      endpoint,
      query: parsed.searchParams.get("q"),
      cursor: parsed.searchParams.has("cursor"),
    });
    let data,
      status = 200;
    if (method === "GET" && endpoint === "/content/manifest")
      data = { release: "1", schemaVersion: 1, bank };
    else if (method === "GET" && endpoint === "/me")
      data = {
        user: {
          id: "history-fixture",
          username: "history_fixture",
          role: "learner",
        },
        csrf: "history-csrf",
        enabled: true,
        ...(state.capabilities
          ? { capabilities: { conversationHistory: 1 } }
          : {}),
      };
    else if (method === "GET" && endpoint === "/usage")
      data = { consumed: 0, reserved: 0, limit: 300000 };
    else if (
      method === "GET" &&
      ["/my/questions", "/runs", "/notes"].includes(endpoint)
    )
      data = { items: [] };
    else if (method === "GET" && endpoint === "/conversations") {
      const q = (parsed.searchParams.get("q") || "").trim();
      if (q === state.delayQuery && q) {
        state.delayStarted = true;
        await pause(state.delayMs);
      }
      if (q === state.failQuery && q) {
        status = 503;
        data = { error: "检索夹具暂时不可用" };
      } else if (!parsed.searchParams.has("limit"))
        data = { items: conversations.slice(0, 100) };
      else {
        const cursor = parsed.searchParams.get("cursor"),
          value = cursor ? untoken(cursor) : null;
        if (value && state.changeOnNextPage) {
          state.changeOnNextPage = false;
          state.revision++;
        }
        if (value && (value.revision !== state.revision || value.q !== q)) {
          status = 409;
          data = { code: "LIST_CHANGED", error: "列表已更新，请刷新结果" };
        } else {
          const matches = conversations.flatMap((item) => {
            if (!q) return [item];
            if (item.title.toLowerCase().includes(q.toLowerCase()))
              return [
                {
                  ...item,
                  matchType: "title",
                  messageId: null,
                  excerpt: item.title,
                },
              ];
            const message = messagesFor(item.id).findLast((entry) =>
              entry.text.toLowerCase().includes(q.toLowerCase()),
            );
            return message
              ? [
                  {
                    ...item,
                    matchType: "message",
                    messageId: message.id,
                    excerpt: message.text.slice(0, 180),
                  },
                ]
              : [];
          });
          const offset = value?.offset || 0,
            limit = Number(parsed.searchParams.get("limit"));
          const end = Math.min(offset + limit, matches.length);
          data = {
            items: matches.slice(offset, end),
            hasMore: end < matches.length,
            nextCursor:
              end < matches.length
                ? token({ offset: end, revision: state.revision, q })
                : null,
            listRevision: String(state.revision),
            generation: "fixture-generation",
          };
        }
      }
    } else if (
      method === "GET" &&
      /^\/conversations\/[^/]+\/messages$/.test(endpoint || "")
    ) {
      const id = endpoint.split("/")[2];
      if (state.missingIds.has(id)) {
        status = 404;
        data = { error: "夹具目标会话已删除" };
      } else data = messagePage(id, parsed.searchParams);
    } else if (
      method === "GET" &&
      /^\/conversations\/[^/]+$/.test(endpoint || "")
    ) {
      const id = endpoint.split("/")[2];
      state.legacyDetails++;
      data = {
        conversation: conversations.find((item) => item.id === id),
        messages: messagesFor(id),
        runs: runList(id),
      };
    } else if (
      method === "POST" &&
      endpoint === `/conversations/${mainId}/messages`
    ) {
      assert.equal(request.headers()["x-csrf-token"], "history-csrf");
      const body = request.postDataJSON();
      state.messages.push({
        id: messageId(161),
        role: "user",
        text: body.text,
        sequence: "161",
        createdAt: "2026-12-05T01:00:00Z",
      });
      state.run = {
        id: "history-run",
        conversation_id: mainId,
        kind: "chat",
        status: "queued",
        output: {},
        fence: 1,
      };
      data = state.run;
    } else if (method === "GET" && endpoint === "/runs/history-run")
      data = state.run;
    if (!data) {
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    await route
      .fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(data),
      })
      .catch((error) => {
        // The delayed request can be intentionally aborted by a newer search.
        if (!qWasIntentionallyDelayed(request.url(), state)) throw error;
      });
  });
  return state;
}
function qWasIntentionallyDelayed(value, state) {
  return (
    state.delayQuery &&
    new URL(value).searchParams.get("q") === state.delayQuery
  );
}
async function enter(page, route = "/ai") {
  await page.goto(url(route));
  await editor(page).waitFor();
}
async function history(page, width) {
  if (width < 1200) {
    const dialog = page.getByRole("dialog", { name: "会话列表", exact: true });
    if (!(await dialog.isVisible()))
      await page
        .getByRole("button", { name: "打开会话列表", exact: true })
        .click();
    await dialog.waitFor();
    return page.locator(".ai-history-drawer");
  }
  return page.locator(".ai-side-history");
}
async function search(page, width, value) {
  const surface = await history(page, width);
  await surface
    .getByRole("textbox", {
      name: width < 1200 ? "搜索会话" : "搜索对话",
      exact: true,
    })
    .fill(value);
  return surface;
}
async function closeHistory(page, width) {
  if (width < 1200)
    await page
      .getByRole("button", { name: "关闭会话列表", exact: true })
      .click();
}
const rows = (surface) => surface.locator(".ai-history-row");
async function loadMore(surface) {
  assert.ok(
    await surface
      .getByRole("button", { name: "加载更多会话", exact: true })
      .count(),
  );
  // Reaching the bottom already starts loading. Clicking a control that is being
  // replaced by its loading state races WebKit's scroll-into-view implementation.
  await surface.locator(".ai-history-items").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
}
async function noOverflow(page) {
  const value = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    viewport: innerWidth,
  }));
  assert.ok(
    value.width <= value.viewport + 1,
    "Page content must stay within the viewport",
  );
}

async function fullHistory(page, state, width) {
  await enter(page);
  await editor(page).fill("检索与清空搜索应保留这份草稿。");
  const surface = await history(page, width);
  await until(
    () => rows(surface).count(),
    (n) => n === 30,
    "First history page has 30 conversations",
  );
  for (
    let attempt = 0;
    attempt < 5 && (await rows(surface).count()) < 150;
    attempt++
  ) {
    const before = await rows(surface).count();
    await loadMore(surface);
    await until(
      () => rows(surface).count(),
      (n) => n > before,
      "Every conversation page is appended once",
    );
  }
  assert.equal(await rows(surface).count(), 150);
  assert.equal(
    new Set(await rows(surface).locator("button:first-child").allTextContents())
      .size,
    150,
  );
  const list = surface.locator(".ai-history-items");
  await list.evaluate((el) => {
    el.scrollTop = 700;
  });
  const scrollBefore = await list.evaluate((el) => el.scrollTop);
  await search(page, width, bodyWord);
  await surface
    .locator(".ai-history-excerpt")
    .getByText(bodyWord, { exact: false })
    .waitFor();
  assert.equal(await rows(surface).count(), 1);
  assert.ok(await surface.locator(".ai-history-match-label").innerText());
  assert.equal(
    decodeURIComponent(new URL(page.url()).hash).includes(bodyWord),
    false,
  );
  await search(page, width, "");
  await until(
    () => rows(surface).count(),
    (n) => n === 150,
    "Clearing search restores the loaded normal list",
  );
  await until(
    () => list.evaluate((el) => el.scrollTop),
    (y) => Math.abs(y - scrollBefore) < 3,
    "Clearing search restores history scroll position",
  );
  await closeHistory(page, width);
  assert.equal(
    await editor(page).inputValue(),
    "检索与清空搜索应保留这份草稿。",
  );
  await noOverflow(page);
}

async function locateMessages(page, state, width) {
  await enter(page);
  const surface = await search(page, width, bodyWord);
  await surface.locator(".ai-history-excerpt").waitFor();
  await rows(surface).locator("button:first-child").click();
  const target = page.locator(`[data-message-id="${messageId(32)}"]`);
  await target.waitFor();
  await until(
    () => target.getAttribute("class"),
    (value) => value.includes("ai-message-highlight"),
    "Matched message receives a visible highlight",
  );
  assert.equal(
    new URL(page.url()).hash.includes("message=" + messageId(32)),
    true,
  );
  const transcript = page.locator(".ai-transcript");
  assert.equal(
    await page
      .getByRole("button", { name: "加载更早消息", exact: true })
      .count(),
    1,
  );
  const before = await transcript.evaluate((el) => {
    el.scrollTop = 0;
    const anchor = el.querySelector(".ai-message[data-message-id]");
    const position = {
      id: anchor.dataset.messageId,
      y: anchor.getBoundingClientRect().y,
    };
    el.dispatchEvent(new Event("scroll"));
    return position;
  });
  await page.locator(`[data-message-id="${messageId(1)}"]`).waitFor();
  const anchor = page.locator(`[data-message-id="${before.id}"]`);
  assert.ok(
    Math.abs((await anchor.boundingBox()).y - before.y) < 5,
    "Prepending earlier messages preserves the visible anchor",
  );
  await page.getByRole("button", { name: "加载较新消息", exact: true }).click();
  assert.ok((await page.locator(".ai-message[data-message-id]").count()) > 40);
  await page.getByRole("button", { name: "回到最新回复", exact: true }).click();
  await page.locator(`[data-message-id="${messageId(160)}"]`).waitFor();
  await until(
    () =>
      transcript.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    (gap) => gap < 20,
    "Returning to latest reaches the latest message",
  );
  assert.equal(
    state.legacyDetails,
    0,
    "Normal reading should use bounded message pages",
  );
  // A failed navigation to B must not retain the previous A as a send target.
  await page.goto(url("/ai/" + conversationId(1)));
  await until(
    () => page.locator(".ai-header > strong").innerText(),
    (value) => value === "旧词项目",
    "The prior conversation opens before the deleted search hit",
  );
  await editor(page).fill("404 前保留在 A 会话的草稿");
  const searchResults = await search(page, width, bodyWord);
  await searchResults.locator(".ai-history-excerpt").waitFor();
  const requestCount = state.requests.length;
  state.missingIds.add(mainId);
  await rows(searchResults).locator("button:first-child").click();
  await page
    .getByRole("alert")
    .filter({ hasText: "夹具目标会话已删除" })
    .waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "发送消息", exact: true })
      .isDisabled(),
    true,
    "A missing target cannot send to the previously open conversation",
  );
  if (await editor(page).isEnabled()) {
    await editor(page).fill("这条消息不能误发到先前会话");
    await editor(page).press("Control+Enter");
  }
  assert.equal(
    state.requests
      .slice(requestCount)
      .filter(
        (item) =>
          item.method === "POST" && /\/messages$/.test(item.endpoint || ""),
      ).length,
    0,
  );
  await page.waitForLoadState("networkidle");
  await page.reload();
  await page
    .getByRole("alert")
    .filter({ hasText: "夹具目标会话已删除" })
    .waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "发送消息", exact: true })
      .isDisabled(),
    true,
    "Reloading a missing target also blocks sending",
  );
  await page.getByRole("button", { name: "新对话", exact: true }).click();
  await until(
    () => editor(page).isEnabled(),
    Boolean,
    "New conversation recovers after a missing history target",
  );
  await editor(page).fill("新会话可以继续输入");
  assert.equal(
    await page
      .getByRole("button", { name: "发送消息", exact: true })
      .isEnabled(),
    true,
  );
  await page.goto(url("/ai/" + conversationId(1)));
  await until(
    () => editor(page).inputValue(),
    (value) => value === "404 前保留在 A 会话的草稿",
    "The prior conversation draft survives the missing target and reload",
  );
}

async function queryStates(page, state, width) {
  await enter(page);
  const surface = await history(page, width);
  state.delayQuery = "旧词";
  await search(page, width, "旧词");
  await until(
    () => state.delayStarted,
    Boolean,
    "The old search starts before the newer query",
  );
  await search(page, width, "新词");
  await rows(surface)
    .getByRole("button", { name: "新词项目", exact: false })
    .waitFor();
  await pause(state.delayMs + 100);
  assert.equal(await rows(surface).count(), 1);
  assert.equal(
    await rows(surface).getByText("旧词项目", { exact: true }).count(),
    0,
    "A stale response must not replace the current query",
  );
  await search(page, width, "完全不存在的词");
  await surface.getByText("没有匹配的对话", { exact: true }).waitFor();
  state.failQuery = "网络失败";
  await search(page, width, state.failQuery);
  await surface
    .getByRole("button", { name: "重试加载会话", exact: true })
    .waitFor();
  assert.equal(
    await surface.getByText("没有匹配的对话", { exact: true }).count(),
    0,
    "A failed search is not an empty result",
  );
  state.failQuery = "";
  await surface
    .getByRole("button", { name: "重试加载会话", exact: true })
    .click();
  await surface.getByText("没有匹配的对话", { exact: true }).waitFor();
  await search(page, width, "");
  await until(
    () => rows(surface).count(),
    (n) => n >= 30,
    "Normal history recovers after search error",
  );
  state.changeOnNextPage = true;
  const count = await rows(surface).count();
  await loadMore(surface);
  await surface
    .getByRole("button", { name: "刷新会话列表", exact: true })
    .waitFor();
  assert.equal(
    await rows(surface).count(),
    count,
    "LIST_CHANGED preserves already loaded history",
  );
  await surface
    .getByRole("button", { name: "刷新会话列表", exact: true })
    .click();
  await until(
    () =>
      surface
        .getByRole("button", { name: "刷新会话列表", exact: true })
        .count(),
    (n) => n === 0,
    "Explicit refresh starts a fresh list revision",
  );
}

async function exportAndDraft(page, state, width) {
  await enter(page, "/ai/" + mainId);
  const visible = await page.locator(".ai-message[data-message-id]").count();
  assert.ok(
    visible > 0 && visible <= 40,
    "Only one bounded message page renders initially",
  );
  await editor(page).fill("这个草稿在导出和新对话后仍属于原会话。");
  const surface = await history(page, width);
  await surface
    .getByRole("button", { name: "账号与额度", exact: true })
    .click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出对话", exact: true }).click();
  const download = await downloadPromise;
  const content = fs.readFileSync(await download.path(), "utf8");
  assert.ok(
    content.includes("消息001") && content.includes("消息160"),
    "Export includes messages outside the currently loaded page",
  );
  assert.equal(
    state.legacyDetails,
    1,
    "Full history is requested only for deliberate export",
  );
  await closeHistory(page, width);
  await page.getByRole("button", { name: "新对话", exact: true }).click();
  await until(
    () => editor(page).inputValue(),
    (value) => value === "",
    "A new conversation gets its own draft",
  );
  await page.waitForLoadState("networkidle");
  await page.goto(url("/ai/" + mainId));
  await editor(page).waitFor();
  await until(
    () => editor(page).inputValue(),
    (value) => value.startsWith("这个草稿"),
    "Returning to the original conversation restores its draft",
  );
}

async function updatesAndLegacy(page, state, width) {
  await enter(page, "/ai/" + mainId);
  await editor(page).fill("本地夹具触发回复，验证读历史时不被拉回底部。");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByRole("button", { name: "停止回复", exact: true }).waitFor();
  await until(
    () => editor(page).inputValue(),
    (value) => value === "",
    "The accepted message clears the composer",
  );
  const transcript = page.locator(".ai-transcript");
  const firstBefore = await transcript
    .locator("article[data-message-id]")
    .first()
    .getAttribute("data-message-id");
  await transcript.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  await until(
    () =>
      transcript
        .locator("article[data-message-id]")
        .first()
        .getAttribute("data-message-id"),
    (id) => !!id && id !== firstBefore,
    "Scrolling to the top prepends an earlier page before reading history",
  );
  await transcript.evaluate((el) => {
    el.scrollTop = 150;
    el.dispatchEvent(new Event("scroll"));
  });
  await pause(100);
  const before = await transcript.evaluate((el) => el.scrollTop);
  state.messages.push({
    id: messageId(162),
    role: "assistant",
    text: "新回复末尾标记：已完成历史阅读检查。",
    sequence: "162",
    runId: "history-run",
    createdAt: "2026-12-05T01:00:01Z",
  });
  state.run = {
    ...state.run,
    status: "succeeded",
    output: { text: state.messages.at(-1).text },
    updated_at: "2026-12-05T01:00:01Z",
  };
  await page.evaluate((run) => {
    for (const source of window.__historyFixtureStreams)
      if (source.readyState !== 2)
        source.dispatchEvent(
          new MessageEvent("snapshot", { data: JSON.stringify(run) }),
        );
  }, state.run);
  await page
    .getByRole("button", { name: "停止回复", exact: true })
    .waitFor({ state: "hidden" });
  assert.ok(
    Math.abs((await transcript.evaluate((el) => el.scrollTop)) - before) < 5,
    "A completed reply must not steal a reader's history position",
  );
  await page.getByRole("button", { name: "回到最新回复", exact: true }).click();
  await page.getByText(state.messages.at(-1).text, { exact: true }).waitFor();
  await page.waitForLoadState("networkidle");
  state.capabilities = false;
  await page.reload();
  await editor(page).waitFor();
  await until(
    () => page.locator(".ai-message").count(),
    (n) => n >= 160,
    "An older backend remains readable through the legacy detail endpoint",
  );
  const surface = await search(page, width, "新词");
  await surface
    .getByRole("button", { name: "新词项目", exact: true })
    .waitFor();
  assert.ok(
    state.requests.some(
      (item) => item.endpoint === "/conversations" && item.query === null,
    ),
    "Legacy mode retains the unpaged endpoint",
  );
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
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ].filter((item) => !selectedWidth || item.width === selectedWidth)) {
      for (const test of [
        {
          name: "all-history-body-search-and-list-restoration",
          run: fullHistory,
        },
        { name: "body-hit-location-and-message-window", run: locateMessages },
        { name: "search-race-error-and-list-revision", run: queryStates },
        { name: "complete-export-and-conversation-draft", run: exportAndDraft },
        {
          name: "reply-reader-position-and-legacy-capability",
          run: updatesAndLegacy,
        },
      ].filter((item) => !filter || item.name.includes(filter))) {
        const context = await browser.newContext({
          viewport,
          serviceWorkers: "block",
          isMobile: viewport.width < 700,
          hasTouch: viewport.width < 700,
        });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const state = await fixture(page);
        try {
          await test.run(page, state, viewport.width);
          await noOverflow(page);
          assert.deepEqual(state.unexpected, []);
          assert.deepEqual(state.errors, []);
          results.push({ width: viewport.width, name: test.name, ok: true });
          await page.screenshot({
            path: path.join(
              output,
              `${engine}-${viewport.width}-${test.name}.png`,
            ),
          });
          console.log(
            `PASS history search ${engine} ${viewport.width} ${test.name}`,
          );
        } catch (error) {
          const screenshot = path.join(
            output,
            `${engine}-${viewport.width}-${test.name}-failure.png`,
          );
          await page.screenshot({ path: screenshot }).catch(() => {});
          results.push({
            width: viewport.width,
            name: test.name,
            ok: false,
            error: error.message,
            screenshot,
            unexpected: state.unexpected,
            pageErrors: state.errors,
          });
          console.log(
            `FAIL history search ${engine} ${viewport.width} ${test.name}: ${error.message}`,
          );
          process.exitCode = 1;
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  assert.ok(results.length, "Filter must select a test");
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
      `results-${engine}${filter || selectedWidth ? "-filtered" : ""}.json`,
    ),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
