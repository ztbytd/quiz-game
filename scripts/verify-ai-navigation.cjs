// Isolated AI navigation checks. All APIs use local fixtures; no account or model is touched.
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
const output = path.join(root, "test-results", "ai-navigation");
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const editor = (page) =>
  page.getByRole("textbox", { name: "给 AI 发送消息", exact: true });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, predicate, message) {
  const deadline = Date.now() + 6000;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await pause(30);
  } while (Date.now() < deadline);
  assert.ok(predicate(value), message);
  return value;
}
async function valueIs(locator, value) {
  await locator.waitFor();
  await until(
    () => locator.inputValue(),
    (actual) => actual === value,
    "Draft must stay with its conversation",
  );
}
function fixtureConversation(index) {
  return {
    id: "navigation-" + String(index + 1).padStart(2, "0"),
    title: "会话" + String(index + 1).padStart(2, "0") + "：前端知识讨论",
    mode: "chat",
    context: {},
    updated_at: "2026-12-05T00:00:00Z",
  };
}
async function fixture(page, count = 45) {
  const state = {
    conversations: Array.from({ length: count }, (_, index) =>
      fixtureConversation(index),
    ),
    renamed: [],
    deleted: [],
    unexpected: [],
    errors: [],
    modelCalls: 0,
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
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
    let data,
      status = 200;
    if (method === "GET" && endpoint === "/content/manifest")
      data = { release: "1", schemaVersion: 1, bank };
    else if (method === "GET" && endpoint === "/me")
      data = {
        user: {
          id: "ai-navigation-learner",
          username: "navigation_fixture",
          role: "learner",
        },
        enabled: true,
        csrf: "navigation-csrf",
      };
    else if (method === "GET" && endpoint === "/usage")
      data = { consumed: 1200, reserved: 0, limit: 300000 };
    else if (method === "GET" && endpoint === "/conversations")
      data = { items: state.conversations };
    else if (
      method === "GET" &&
      ["/my/questions", "/runs", "/notes"].includes(endpoint)
    )
      data = { items: [] };
    else if (/^\/conversations\/[^/]+$/.test(endpoint)) {
      const id = endpoint.split("/")[2],
        conversation = state.conversations.find((item) => item.id === id);
      if (!conversation) {
        status = 404;
        data = { error: "Fixture conversation missing" };
      } else if (method === "GET")
        data = {
          conversation,
          messages: [
            {
              id: id + "-message",
              role: "assistant",
              text: "这里是已保存的知识讨论。",
              result: null,
            },
          ],
          runs: [],
        };
      else if (method === "PATCH") {
        assert.equal(request.headers()["x-csrf-token"], "navigation-csrf");
        conversation.title = request.postDataJSON().title;
        state.renamed.push(id);
        data = conversation;
      } else if (method === "DELETE") {
        assert.equal(request.headers()["x-csrf-token"], "navigation-csrf");
        state.conversations = state.conversations.filter(
          (item) => item.id !== id,
        );
        state.deleted.push(id);
        data = { ok: true };
      }
    } else if (method === "GET" && endpoint === "/ai-settings")
      data = {
        source: "site",
        configured: false,
        baseUrl: "https://fixture.example/v1",
        model: "fixture-model",
        hasKey: false,
        keyHint: null,
        defaultConfigured: true,
        defaultBaseUrl: "https://fixture.example/v1",
        defaultModel: "fixture-model",
        configurationAvailable: true,
        enabled: true,
      };
    if (!data) {
      if (
        method === "POST" &&
        /\/(messages|generations|test)$/.test(endpoint || "")
      )
        state.modelCalls++;
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    return route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  return state;
}
async function enter(page, conversation = "") {
  await page.goto(url("/ai" + (conversation ? "/" + conversation : "")));
  await editor(page).waitFor();
}
async function openHistory(page, width) {
  if (width < 700) {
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
async function searchHistory(page, width, value) {
  const history = await openHistory(page, width);
  await history
    .getByRole("textbox", {
      name: width < 700 ? "搜索会话" : "搜索对话",
      exact: true,
    })
    .fill(value);
  return history;
}
async function selectConversation(page, width, title) {
  const history = await openHistory(page, width);
  await history.getByRole("button", { name: title, exact: true }).click();
  await until(
    () => page.locator(".ai-header > strong").innerText(),
    (value) => value === title,
    "Selected conversation should appear in the header",
  );
}
async function geometry(page, width, height) {
  await enter(page);
  if (width >= 700) {
    assert.equal(
      await page.locator('.sidebar nav[aria-label="主要导航"]').count(),
      0,
    );
    assert.equal(
      await page.locator('.sidebar nav[aria-label="备考工具"]').count(),
      0,
    );
    assert.equal(
      await page
        .locator(".ai-header")
        .getByRole("button", { name: "新对话", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page
        .locator(".ai-header")
        .getByRole("button", { name: "账号与额度", exact: true })
        .count(),
      0,
    );
    const list = page.locator(".ai-side-history .ai-history-items");
    const start = await page
      .locator(".ai-side-history .ai-new-chat")
      .boundingBox();
    const account = await page
      .locator(".sidebar")
      .getByRole("button", { name: "账号与额度", exact: true })
      .boundingBox();
    assert.ok(
      start && start.y < 210 && start.height >= 40,
      "New chat should stay near the top of the conversation sidebar",
    );
    assert.ok(
      account &&
        account.y > height / 2 &&
        account.y + account.height <= height + 1,
      "Account controls should be visible at the sidebar bottom",
    );
    const metrics = await list.evaluate((el) => ({
      scroll: el.scrollHeight,
      client: el.clientHeight,
    }));
    assert.ok(
      metrics.scroll > metrics.client + 300 && metrics.client > 70,
      "Long history must scroll in its own remaining space",
    );
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const end = await page
      .locator(".ai-side-history .ai-new-chat")
      .boundingBox();
    const accountEnd = await page
      .locator(".sidebar")
      .getByRole("button", { name: "账号与额度", exact: true })
      .boundingBox();
    assert.equal(Math.round(end.y), Math.round(start.y));
    assert.equal(Math.round(accountEnd.y), Math.round(account.y));
    assert.ok(
      await page
        .locator(".sidebar")
        .evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
      "The sidebar itself must not become a nested full-page scroller",
    );
  } else {
    const newButton = page
      .locator(".ai-header")
      .getByRole("button", { name: "新对话", exact: true });
    await newButton.waitFor();
    assert.match(await newButton.innerText(), /新对话/);
    assert.equal(
      await page
        .locator(".ai-header")
        .getByRole("button", { name: "账号与额度", exact: true })
        .count(),
      0,
    );
    const history = await openHistory(page, width);
    const list = history.locator(".ai-history-items");
    assert.ok(
      await list.evaluate((el) => el.scrollHeight > el.clientHeight + 200),
    );
    const account = await history
      .getByRole("button", { name: "账号与额度", exact: true })
      .boundingBox();
    assert.ok(
      account && account.y + account.height <= height + 1,
      "Phone drawer account actions must remain visible without scrolling all history",
    );
    await page.screenshot({
      path: path.join(
        output,
        `${engine}-${width}x${height}-history-drawer.png`,
      ),
    });
    await page
      .getByRole("button", { name: "关闭会话列表", exact: true })
      .click();
  }
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  await page.screenshot({
    path: path.join(output, `${engine}-${width}x${height}-workspace.png`),
  });
  if (width < 700) await openHistory(page, width);
  await page
    .getByRole("link", { name: "返回学习", exact: true })
    .filter({ visible: true })
    .click();
  await until(
    () => page.locator(".app-shell").getAttribute("class"),
    (value) => !value.includes("is-ai"),
    "Return to learning should leave the standalone AI workspace",
  );
  if (width >= 700)
    assert.ok(
      await page.locator('.sidebar nav[aria-label="主要导航"]').isVisible(),
    );
}
async function historyActions(page, state, width) {
  await enter(page, "navigation-01");
  let history = await searchHistory(page, width, "会话02");
  assert.equal(await history.locator(".ai-history-row").count(), 1);
  const second = state.conversations[1].title;
  await selectConversation(page, width, second);
  history = await searchHistory(page, width, "");
  const row = history.locator(".ai-history-row").filter({
    hasText: second,
  });
  page.once("dialog", (dialog) => {
    assert.equal(dialog.type(), "prompt");
    void dialog.accept("会话02：已改名");
  });
  if (width >= 700) await row.hover();
  await row.getByRole("button", { name: "重命名会话", exact: true }).click();
  await until(
    () => Promise.resolve(state.renamed.length),
    (count) => count === 1,
    "Rename must target the selected conversation",
  );
  await history
    .getByRole("button", { name: "会话02：已改名", exact: true })
    .waitFor();
  const renamedRow = history
    .locator(".ai-history-row")
    .filter({ hasText: "会话02：已改名" });
  page.once("dialog", (dialog) => {
    assert.equal(dialog.type(), "confirm");
    void dialog.accept();
  });
  if (width >= 700) await renamedRow.hover();
  await renamedRow
    .getByRole("button", { name: "删除会话", exact: true })
    .click();
  await until(
    () => Promise.resolve(state.deleted.length),
    (count) => count === 1,
    "Delete should remove only the chosen fixture conversation",
  );
  assert.deepEqual(state.deleted, ["navigation-02"]);
  assert.equal(state.conversations.length, 44);
  let account = (width < 700 ? history : page.locator(".sidebar")).getByRole(
    "button",
    { name: "账号与额度", exact: true },
  );
  await account.click();
  const menu = page
    .locator(".ai-sidebar-account .ai-account")
    .filter({ visible: true });
  await menu.waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.ok(
    await account.evaluate((element) => document.activeElement === element),
    "Escape should return focus to the fixed account trigger",
  );
  if (width < 700) {
    const dialog = page.getByRole("dialog", { name: "会话列表", exact: true });
    assert.ok(
      await dialog.isVisible(),
      "The first Escape must close only the account menu",
    );
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(
      await page
        .getByRole("button", { name: "打开会话列表", exact: true })
        .evaluate((element) => document.activeElement === element),
      "Closing the history drawer should return focus to its header opener",
    );
    history = await openHistory(page, width);
    account = history.getByRole("button", { name: "账号与额度", exact: true });
  }
  await account.click();
  await menu.getByRole("link", { name: "AI 设置", exact: true }).click();
  await page.getByRole("heading", { name: "AI 设置", exact: true }).waitFor();
  assert.equal(await page.locator('input[name="apiKey"]').inputValue(), "");
}
async function newDraftAndEmbedded(page, state, width) {
  const original = state.conversations[0].title;
  await enter(page, "navigation-01");
  await editor(page).fill("这段草稿属于会话01");
  const newChat = () =>
    width < 700
      ? page
          .locator(".ai-header")
          .getByRole("button", { name: "新对话", exact: true })
      : page.locator(".ai-side-history .ai-new-chat");
  await newChat().click();
  await valueIs(editor(page), "");
  await editor(page).fill("这是独立新对话的草稿");
  await selectConversation(page, width, original);
  await valueIs(editor(page), "这段草稿属于会话01");
  await newChat().click();
  await valueIs(editor(page), "这是独立新对话的草稿");
  const question = bank.questions.find((question) => question.kind === "oral");
  await page.goto(url("/practice?question=" + encodeURIComponent(question.id)));
  await page.getByRole("button", { name: "问 AI", exact: true }).click();
  await page.locator(".ai-embedded").waitFor();
  assert.equal(await page.locator(".ai-embedded .ai-side-history").count(), 0);
  assert.equal(
    await page
      .locator(".ai-embedded")
      .getByRole("button", { name: "关闭 AI", exact: true })
      .count(),
    1,
  );
  await page.getByRole("button", { name: "关闭 AI", exact: true }).click();
  await page.locator(".question-prompt").waitFor();
  assert.ok(!page.url().includes("#/ai"));
}

async function sparseHistory(page, state, width, height) {
  await enter(page);
  const metrics = [];
  for (const count of [0, 1]) {
    if (count) {
      state.conversations = [fixtureConversation(0)];
      await page.reload();
      await editor(page).waitFor();
    }
    const history = await openHistory(page, width);
    const surface = width < 700 ? history : page.locator(".sidebar");
    const list = history.locator(".ai-history-items");
    const label = history.locator(".ai-history-label");
    assert.equal(await history.locator(".ai-history-row").count(), count);
    assert.equal(
      await label.isVisible(),
      count > 0,
      "Empty history must not display a false section of recent conversations",
    );
    if (!count) {
      await history
        .locator(".ai-history-empty")
        .getByText("暂无对话", { exact: true })
        .waitFor();
      assert.equal(
        await history.getByText("开始一段新对话", { exact: true }).count(),
        0,
        "Empty guidance must not look like a conversation row",
      );
    } else {
      const search = history.getByRole("textbox", {
        name: width < 700 ? "搜索会话" : "搜索对话",
        exact: true,
      });
      await search.fill("没有这样的会话");
      await history
        .locator(".ai-history-empty")
        .getByText("没有匹配的对话", { exact: true })
        .waitFor();
      assert.equal(await history.locator(".ai-history-row").count(), 0);
      await search.fill("");
      await history
        .getByRole("button", {
          name: state.conversations[0].title,
          exact: true,
        })
        .waitFor();
      assert.equal(await history.locator(".ai-history-empty").count(), 0);
    }
    const newChat = await history.locator(".ai-new-chat").boundingBox();
    const searchBox = await history.locator(".ai-history-search").boundingBox();
    const footer = surface.locator(".ai-history-footer");
    const account = await footer
      .getByRole("button", { name: "账号与额度", exact: true })
      .boundingBox();
    const back = await footer
      .getByRole("link", { name: "返回学习", exact: true })
      .boundingBox();
    assert.ok(newChat && searchBox && account && back);
    const gap = searchBox.y - newChat.y - newChat.height;
    assert.ok(
      gap >= -1 && gap <= 17,
      "New chat and search should form one compact action group",
    );
    assert.ok(
      Math.abs(newChat.x - searchBox.x) <= 2 &&
        Math.abs(newChat.width - searchBox.width) <= 2,
      "Action and search edges should align",
    );
    assert.ok(
      newChat.height >= 44 && searchBox.height >= 44,
      "Both top controls should retain touch-sized targets",
    );
    assert.ok(
      newChat.y < 120,
      "New chat should sit close to the workspace identity",
    );
    assert.ok(
      back.y < account.y &&
        account.y > height / 2 &&
        account.y + account.height <= height + 1,
      "Return and account actions should stay together at the bottom",
    );
    assert.ok(
      await surface.evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
      "Sparse history must not create a whole-sidebar scrollbar",
    );
    assert.ok(
      await list.evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
      "An empty or single-item history should not need scrolling",
    );
    const documentSize = await page.evaluate(() => ({
      scroll: document.scrollingElement.scrollHeight,
      client: document.scrollingElement.clientHeight,
      width: document.scrollingElement.scrollWidth,
      viewport: innerWidth,
    }));
    assert.ok(
      documentSize.scroll <= documentSize.client + 1 &&
        documentSize.width <= documentSize.viewport + 1,
      "The app document must fit the viewport without page scrolling",
    );
    if (width >= 700)
      assert.equal(
        await surface.locator(".brand strong span").isVisible(),
        false,
        "The AI workspace should use a compact brand without its learning subtitle",
      );
    metrics.push({
      count,
      newChat,
      searchBox,
      gap,
      back,
      account,
      documentSize,
    });
    await page.screenshot({
      path: path.join(
        output,
        `${engine}-${width}x${height}-history-${count}-full.png`,
      ),
    });
    await surface.screenshot({
      path: path.join(
        output,
        `${engine}-${width}x${height}-history-${count}-sidebar.png`,
      ),
    });
    if (width < 700)
      await page
        .getByRole("button", { name: "关闭会话列表", exact: true })
        .click();
  }
  state.sparseMetrics = metrics;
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
      { width: 390, height: 568 },
      { width: 1440, height: 650 },
      { width: 1440, height: 1000 },
    ]) {
      for (const test of [
        { name: "standalone-history-layout-and-return", run: geometry },
        {
          name: "search-switch-rename-delete-and-settings",
          run: historyActions,
        },
        { name: "new-chat-drafts-and-embedded-ai", run: newDraftAndEmbedded },
        {
          name: "empty-and-single-history-visual-hierarchy",
          run: sparseHistory,
          count: 0,
        },
      ].filter((test) => !filter || test.name.includes(filter))) {
        const context = await browser.newContext({
          viewport,
          serviceWorkers: "block",
          isMobile: viewport.width < 700,
          hasTouch: viewport.width < 700,
        });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const state = await fixture(page, test.count ?? 45);
        try {
          if (test.run === geometry)
            await geometry(page, viewport.width, viewport.height);
          else await test.run(page, state, viewport.width, viewport.height);
          assert.deepEqual(state.unexpected, []);
          assert.deepEqual(state.errors, []);
          assert.equal(state.modelCalls, 0);
          results.push({
            ...viewport,
            name: test.name,
            ok: true,
            ...(state.sparseMetrics ? { metrics: state.sparseMetrics } : {}),
          });
          console.log(
            `PASS ai navigation ${engine} ${viewport.width}x${viewport.height} ${test.name}`,
          );
        } catch (error) {
          const screenshot = path.join(
            output,
            `${engine}-${viewport.width}x${viewport.height}-${test.name}-failure.png`,
          );
          await page.screenshot({ path: screenshot }).catch(() => {});
          results.push({
            ...viewport,
            name: test.name,
            ok: false,
            error: error.message,
            screenshot,
            unexpected: state.unexpected,
            pageErrors: state.errors,
          });
          console.log(
            `FAIL ai navigation ${engine} ${viewport.width}x${viewport.height} ${test.name}: ${error.message}`,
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
  assert.ok(results.length, "Filter must select a case");
  const report = {
    ok: results.every((item) => item.ok),
    browser: engine,
    base: site.href,
    filter,
    mockedApi: true,
    realAccountWrites: 0,
    modelCalls: 0,
    results,
  };
  fs.writeFileSync(
    path.join(output, `results-${engine}${filter ? "-filtered" : ""}.json`),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
