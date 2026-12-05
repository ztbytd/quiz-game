// Model discovery/capability acceptance; all APIs and paid jobs are synthetic fixtures.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { openAiAccount } = require("./ai-navigation-helpers.cjs");
const root = path.resolve(__dirname, ".."),
  bank = JSON.parse(
    fs.readFileSync(path.join(root, "src/data/bank.json"), "utf8"),
  );
const site = new URL(process.env.BASE_URL || "http://127.0.0.1:4176/quiz/");
site.hash = site.search = "";
if (!site.pathname.endsWith("/")) site.pathname += "/";
const url = (route) => site.href + "#" + route,
  engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const filter =
  process.argv.find((arg) => arg.startsWith("--filter="))?.slice(9) || "";
const widthFilter = Number(
  process.argv.find((arg) => arg.startsWith("--width="))?.slice(8) || 0,
);
const output = path.join(root, "test-results/model-capabilities"),
  chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const kinds = ["chat", "stream", "structured"],
  labels = { chat: "聊天", stream: "连续流式", structured: "结构化出题" };
const field = (page, name) => page.locator(`input[name="${name}"]`);
async function until(read, predicate, message) {
  let value;
  const deadline = Date.now() + 8000;
  do {
    value = await read();
    if (predicate(value)) return value;
    await pause(25);
  } while (Date.now() < deadline);
  assert.ok(predicate(value), message);
}
async function fixture(page) {
  const state = {
    owner: "a",
    authenticated: true,
    supported: true,
    version: 0,
    model: "fixture-model",
    baseUrl: "https://fixture.invalid/v1",
    checks: {},
    models: 0,
    posts: [],
    saves: [],
    cancels: 0,
    capReads: 0,
    failModels: false,
    holdModels: false,
    holdCaps: false,
    held: [],
    unexpected: [],
    errors: [],
  };
  const fingerprint = () =>
    (state.owner === "a" ? "a" : "b").repeat(63) + String(state.version % 10);
  const metadata = () => ({
    source: "personal",
    configured: true,
    baseUrl: state.baseUrl,
    model: state.model,
    hasKey: true,
    keyHint: "••••fixture",
    defaultConfigured: true,
    defaultBaseUrl: "https://site.fixture.invalid/v1",
    defaultModel: "site-model",
    configurationAvailable: true,
    enabled: true,
    ...(state.supported
      ? { discoveryAvailable: true, capabilityChecksAvailable: true }
      : {}),
  });
  const identity = () => ({
    user: {
      id: "cap-owner-" + state.owner,
      username: "cap_" + state.owner,
      role: "learner",
    },
    enabled: true,
    csrf: "fixture-csrf",
  });
  const capStatus = () => ({
    fingerprint: fingerprint(),
    configured: true,
    model: state.model,
    baseUrl: state.baseUrl,
    checks: kinds.map((kind) => ({
      kind,
      result: state.checks[kind]?.result || {
        kind,
        status: "unverified",
        checkedAt: "",
        detail: "尚未主动验证",
      },
      run: state.checks[kind]?.run || null,
    })),
  });
  state.finish = (
    kind,
    status = "verified",
    detail = "这项能力已经过单独验证。",
  ) => {
    const current = state.checks[kind];
    assert.ok(current);
    current.run = {
      ...current.run,
      status: "succeeded",
      output: {
        capability: { kind, status, checkedAt: "2026-12-05T01:00:00Z", detail },
      },
    };
    current.result = current.run.output.capability;
  };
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
    const req = route.request(),
      parsed = new URL(req.url()),
      endpoint = parsed.pathname.match(/\/api\/v1(\/.*)$/)?.[1],
      method = req.method();
    if (
      !endpoint &&
      parsed.origin === site.origin &&
      ["GET", "HEAD"].includes(method)
    )
      return route.continue();
    let data,
      status = 200;
    if (endpoint === "/content/manifest" && method === "GET")
      data = { release: "1", schemaVersion: 1, bank };
    else if (endpoint === "/me" && method === "GET") {
      status = state.authenticated ? 200 : 401;
      data = state.authenticated ? identity() : { error: "请先登录" };
    } else if (endpoint === "/usage" && method === "GET")
      data = { consumed: 0, reserved: 0, limit: 300000 };
    else if (
      ["/conversations", "/my/questions", "/runs", "/notes"].includes(
        endpoint,
      ) &&
      method === "GET"
    )
      data = { items: [] };
    else if (endpoint === "/ai-settings" && method === "GET") data = metadata();
    else if (endpoint === "/ai-settings" && method === "PUT") {
      const value = req.postDataJSON();
      state.saves.push(value);
      state.version++;
      state.baseUrl = value.baseUrl;
      state.model = value.model;
      state.checks = {};
      data = metadata();
    } else if (endpoint === "/ai-settings/models") {
      state.models++;
      data = { items: ["fixture-model", "fixture-large"], cached: false };
      if (state.failModels) {
        status = 502;
        data = {
          error: "该服务暂时无法读取模型列表，可继续手动填写模型名称。",
        };
      }
      if (state.holdModels) {
        state.held.push({ route, data });
        return;
      }
    } else if (endpoint === "/ai-settings/capabilities" && method === "GET") {
      state.capReads++;
      data = capStatus();
      if (state.holdCaps) {
        state.held.push({ route, data });
        return;
      }
    } else if (
      /^\/ai-settings\/capabilities\/(chat|stream|structured)$/.test(
        endpoint || "",
      ) &&
      method === "POST"
    ) {
      const kind = endpoint.split("/").at(-1),
        body = req.postDataJSON();
      state.posts.push({ kind, body });
      assert.equal(body.fingerprint, fingerprint());
      assert.ok(body.key);
      assert.equal(body.apiKey, undefined);
      const run = {
        id: "fixture-cap-" + state.posts.length,
        kind: "capability",
        status: "queued",
        created_at: "2026-12-05T00:00:00Z",
        output: {},
      };
      state.checks[kind] = {
        run,
        result: {
          kind,
          status: "unverified",
          checkedAt: "2026-12-05T00:00:00Z",
          detail: "正在验证",
        },
      };
      data = run;
    } else if (
      /^\/runs\/fixture-cap-[^/]+\/cancel$/.test(endpoint || "") &&
      method === "POST"
    ) {
      state.cancels++;
      const check = Object.values(state.checks).find(
        (item) => item.run.id === endpoint.split("/")[2],
      );
      check.run.status = "canceled";
      check.result.detail = "验证已取消";
      data = check.run;
    } else if (endpoint === "/auth/logout" && method === "POST") {
      state.authenticated = false;
      data = { ok: true };
    } else if (endpoint === "/auth/login" && method === "POST") {
      assert.equal(req.postDataJSON().username, "cap_b");
      state.owner = "b";
      state.authenticated = true;
      state.checks = {};
      state.holdCaps = false;
      data = identity();
    } else {
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    if (
      ["POST", "PUT", "DELETE"].includes(method) &&
      endpoint.startsWith("/ai-settings")
    )
      assert.equal(req.headers()["x-csrf-token"], "fixture-csrf");
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  return state;
}
async function enter(page) {
  await page.goto(url("/settings"));
  await field(page, "model").waitFor();
  await page.locator('[data-capability="chat"]').waitFor();
}
async function refresh(page) {
  await page.getByRole("button", { name: "刷新验证记录", exact: true }).click();
  await until(
    () =>
      page
        .getByRole("button", { name: "刷新验证记录", exact: true })
        .isEnabled(),
    Boolean,
    "Capability refresh completes",
  );
}
async function modelDiscovery(page, state) {
  await enter(page);
  assert.equal(state.posts.length, 0);
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  await page.getByText(/已读取2个模型/).waitFor();
  assert.equal(await page.locator("datalist option").count(), 2);
  assert.equal(state.posts.length, 0);
  state.failModels = true;
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  await page.getByText(/可继续手动填写模型名称/).waitFor();
  await field(page, "model").fill("manual-fallback-model");
  assert.equal(
    await field(page, "model").inputValue(),
    "manual-fallback-model",
  );
  state.failModels = false;
  state.holdModels = true;
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  await until(
    () => state.held.length,
    (n) => n > 0,
    "Old model list request is held",
  );
  await field(page, "baseUrl").fill("https://new-provider.fixture.invalid/v1");
  state.holdModels = false;
  await state.release();
  await pause(100);
  assert.equal(
    await page.locator("datalist option").count(),
    0,
    "A late old-provider model list cannot populate the new draft",
  );
}
async function independentChecks(page, state) {
  await enter(page);
  await page.getByRole("button", { name: "验证聊天", exact: true }).click();
  await page
    .getByRole("button", { name: "取消聊天验证", exact: true })
    .waitFor();
  assert.deepEqual(
    state.posts.map((x) => x.kind),
    ["chat"],
  );
  state.finish("chat");
  await refresh(page);
  assert.match(
    await page.locator('[data-capability="chat"]').innerText(),
    /已验证/,
  );
  assert.match(
    await page.locator('[data-capability="structured"]').innerText(),
    /未验证/,
  );
  await page.getByRole("button", { name: "验证连续流式", exact: true }).click();
  state.finish(
    "stream",
    "unverified",
    "本次正文集中到达，未验证连续流式体验。",
  );
  await refresh(page);
  await page
    .getByText("本次正文集中到达，未验证连续流式体验。", { exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "验证结构化出题", exact: true })
    .click();
  state.finish("structured", "failed", "响应未通过实际练习题结构校验。");
  await refresh(page);
  assert.match(
    await page.locator('[data-capability="structured"]').innerText(),
    /失败/,
  );
  state.checks.structured.run = {
    ...state.checks.structured.run,
    status: "outcome_unknown",
  };
  state.checks.structured.result = {
    kind: "structured",
    status: "unverified",
    checkedAt: "2026-12-05T01:00:00Z",
    detail: "上次验证结果和用量待核实",
  };
  await refresh(page);
  const count = state.posts.length;
  await page
    .getByRole("button", { name: "重新验证结构化出题", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "再次验证模型能力",
    exact: true,
  });
  await dialog.waitFor();
  assert.equal(state.posts.length, count);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(state.posts.length, count);
  await page
    .getByRole("button", { name: "重新验证结构化出题", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "确认再次验证", exact: true })
    .click();
  await until(
    () => state.posts.length,
    (n) => n === count + 1,
    "Unknown retries require a separate explicit action",
  );
  assert.equal(state.posts.at(-1).body.acknowledgeUnknown, true);
  await page
    .getByRole("button", { name: "取消结构化出题验证", exact: true })
    .click();
  await until(
    () => state.cancels,
    (n) => n === 1,
    "An explicit capability task can be canceled",
  );
}
async function draftAndCache(page, state) {
  await enter(page);
  await page.getByRole("button", { name: "验证聊天", exact: true }).click();
  state.finish("chat");
  await refresh(page);
  const secret = "fixture-new-key-never-persist";
  await field(page, "apiKey").evaluate((input, value) => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(input, value);
  }, secret);
  await page.getByRole("button", { name: "重新验证聊天", exact: true }).click();
  assert.equal(
    state.posts.length,
    1,
    "Native autofill without input events cannot accidentally test the previous saved configuration",
  );
  await field(page, "apiKey").fill(secret);
  await field(page, "model").fill("changed-model");
  assert.equal(
    await page
      .getByRole("button", { name: "重新验证聊天", exact: true })
      .isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await until(
    () => state.saves.length,
    (n) => n === 1,
    "A model draft is saved explicitly",
  );
  await page.getByRole("button", { name: "验证聊天", exact: true }).waitFor();
  assert.equal(await field(page, "apiKey").inputValue(), "");
  assert.equal(
    state.posts.length,
    1,
    "Saving config never verifies any capability automatically",
  );
  assert.equal(
    await page.evaluate(
      (value) =>
        Object.values(localStorage)
          .concat(Object.values(sessionStorage))
          .some((item) => item.includes(value)),
      secret,
    ),
    false,
  );
}
async function accountIsolation(page, state, width) {
  state.holdCaps = true;
  state.checks.chat = {
    run: { id: "old-private-run", kind: "capability", status: "succeeded" },
    result: {
      kind: "chat",
      status: "verified",
      checkedAt: "2026-12-05T01:00:00Z",
      detail: "甲账号私有验证标记",
    },
  };
  await page.goto(url("/settings"));
  await field(page, "model").waitFor();
  await until(
    () => state.held.length,
    (n) => n > 0,
    "Old capability read is in flight",
  );
  await page.goto(url("/ai"));
  await page
    .getByRole("textbox", { name: "给 AI 发送消息", exact: true })
    .waitFor();
  await openAiAccount(page, { width });
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await page.getByLabel("用户名", { exact: true }).fill("cap_b");
  await page.getByLabel("密码", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page
    .getByRole("textbox", { name: "给 AI 发送消息", exact: true })
    .waitFor();
  await enter(page);
  await state.release();
  await pause(100);
  assert.equal(
    (await page.locator(".capability-checks").innerText()).includes(
      "甲账号私有验证标记",
    ),
    false,
  );
  state.supported = false;
  const reads = state.capReads;
  await page.reload();
  await field(page, "model").waitFor();
  assert.equal(await page.locator(".capability-checks").count(), 0);
  assert.equal(
    await page
      .getByRole("button", { name: "读取模型列表", exact: true })
      .count(),
    0,
  );
  assert.equal(state.capReads, reads);
}
async function geometry(page, state, width, height) {
  await enter(page);
  const button = page.getByRole("button", {
    name: "验证结构化出题",
    exact: true,
  });
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  assert.ok(
    box && box.height >= 44 && box.y >= 0 && box.y + box.height <= height + 1,
  );
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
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
      for (const [name, run] of [
        ["model-list-and-manual-fallback", modelDiscovery],
        ["three-independent-checks-and-unknown-consent", independentChecks],
        ["draft-save-invalidates-cache", draftAndCache],
        ["account-isolation-and-legacy-entry", accountIsolation],
      ])
        cases.push({ name, run, viewport });
    for (const viewport of [
      { width: 768, height: 900 },
      { width: 390, height: 568 },
    ])
      cases.push({
        name: "capability-controls-reachable",
        run: geometry,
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
      const state = await fixture(page);
      try {
        await test.run(page, state, test.viewport.width, test.viewport.height);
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
          capabilityRequests: state.posts.length,
        });
        console.log(
          `PASS model-capabilities ${engine} ${test.viewport.width} ${test.name}`,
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
          unexpected: state.unexpected,
          pageErrors: state.errors,
          screenshot,
        });
        process.exitCode = 1;
        console.log(
          `FAIL model-capabilities ${engine} ${test.viewport.width} ${test.name}: ${error.message}`,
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
