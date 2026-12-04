// Isolated learner UI checks. Every API is intercepted; no real key or model is used.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { openAiAccount } = require("./ai-navigation-helpers.cjs");

const root = path.resolve(__dirname, "..");
const bank = JSON.parse(
  fs.readFileSync(path.join(root, "src/data/bank.json"), "utf8"),
);
const site = new URL(process.env.BASE_URL || "http://127.0.0.1:4176/quiz/");
site.hash = "";
site.search = "";
if (!site.pathname.endsWith("/")) site.pathname += "/";
const url = (route) => site.href + "#" + route;
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const filter =
  process.argv.find((arg) => arg.startsWith("--filter="))?.slice(9) || "";
const output = path.join(root, "test-results", "ai-settings");
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const secret = "fixture-key-current-9!";
const originalSecret = "fixture-key-original-4XYZ";
const customUrl = "https://fixture.personal.example/v1";
const customModel = "fixture-personal-model";
const field = (page, name) => page.locator(`input[name="${name}"]`);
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
    "Input value should match the submitted draft",
  );
}
function metadata(state) {
  const personal = state.saved;
  return {
    source: personal ? "personal" : state.defaultConfigured ? "site" : "none",
    configured: !!personal,
    baseUrl: personal?.baseUrl || state.defaultBaseUrl,
    model: personal?.model || state.defaultModel,
    hasKey: !!personal?.key,
    keyHint: personal?.key ? "•••• " + personal.key.slice(-4) : null,
    defaultConfigured: state.defaultConfigured,
    defaultBaseUrl: state.defaultBaseUrl,
    defaultModel: state.defaultModel,
    configurationAvailable: state.configurationAvailable,
    allowPrivateUrls: false,
    enabled: !!personal?.key || state.defaultConfigured,
    ...(state.configurationAvailable
      ? {}
      : { message: "当前部署尚未启用个人配置，请联系部署者。" }),
  };
}
async function installFixture(page, options = {}) {
  const state = {
    authenticated: true,
    configurationAvailable: true,
    defaultConfigured: true,
    defaultBaseUrl: "https://fixture.site.example/v1",
    defaultModel: "fixture-site-model",
    saved: null,
    failTest: false,
    failSave: false,
    tests: [],
    saves: [],
    deletes: 0,
    unexpected: [],
    errors: [],
    urls: [],
    ...options,
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const parsed = new URL(request.url());
    state.urls.push(request.url());
    const endpoint = parsed.pathname.match(/\/api\/v1(\/.*)$/)?.[1];
    const method = request.method();
    if (
      !endpoint &&
      parsed.origin === site.origin &&
      ["GET", "HEAD"].includes(method)
    )
      return route.continue();
    let status = 200,
      data;
    if (method === "GET" && endpoint === "/content/manifest")
      data = { release: "1", schemaVersion: 1, bank };
    else if (method === "GET" && endpoint === "/me") {
      status = state.authenticated ? 200 : 401;
      data = state.authenticated
        ? {
            user: {
              id: "settings-learner",
              username: "settings_fixture",
              role: "learner",
            },
            enabled: metadata(state).enabled,
            csrf: "settings-fixture-csrf",
          }
        : { error: "请先登录 AI 学习空间" };
    } else if (!state.authenticated && endpoint === "/ai-settings") {
      status = 401;
      data = { error: "请先登录 AI 学习空间" };
    } else if (method === "GET" && endpoint === "/ai-settings")
      data = metadata(state);
    else if (method === "GET" && endpoint === "/usage")
      data = { consumed: 0, reserved: 0, limit: 300000 };
    else if (
      method === "GET" &&
      ["/conversations", "/my/questions", "/runs", "/notes"].includes(endpoint)
    )
      data = { items: [] };
    else if (method === "POST" && endpoint === "/ai-settings/test") {
      const body = request.postDataJSON();
      state.tests.push(body);
      status = state.failTest ? 502 : 200;
      data = state.failTest
        ? { error: "隔离回归：连接测试失败", requestId: "fixture-test" }
        : { ok: true, model: body.model, latencyMs: 37 };
    } else if (method === "PUT" && endpoint === "/ai-settings") {
      const body = request.postDataJSON();
      state.saves.push(body);
      if (state.failSave) {
        status = 503;
        data = { error: "隔离回归：保存失败", requestId: "fixture-save" };
      } else if (!body.apiKey?.trim() && !state.saved?.key) {
        status = 400;
        data = { error: "首次配置需要 API Key", requestId: "fixture-key" };
      } else {
        state.saved = {
          baseUrl: body.baseUrl,
          model: body.model,
          key: body.apiKey?.trim() || state.saved.key,
        };
        data = metadata(state);
      }
    } else if (method === "DELETE" && endpoint === "/ai-settings") {
      state.deletes++;
      state.saved = null;
      data = metadata(state);
    } else {
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    if (
      ["POST", "PUT", "DELETE"].includes(method) &&
      endpoint?.startsWith("/ai-settings")
    ) {
      if (request.headers()["x-csrf-token"] !== "settings-fixture-csrf") {
        state.errors.push(
          "Settings mutation did not include the session CSRF token",
        );
        status = 403;
        data = { error: "登录状态已变化，请刷新后再试" };
      }
    }
    return route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  return state;
}
async function enter(page) {
  await page.goto(url("/settings"));
  await page.getByRole("heading", { name: "AI 设置", exact: true }).waitFor();
  await field(page, "baseUrl").waitFor();
}
async function fillDraft(page, key = secret) {
  await field(page, "baseUrl").fill(customUrl);
  await field(page, "model").fill(customModel);
  await field(page, "apiKey").fill(key);
}
async function noStoredSecret(page, state) {
  const candidates = [
    secret,
    originalSecret,
    ...state.tests.map((item) => item.apiKey),
    ...state.saves.map((item) => item.apiKey),
  ].filter(Boolean);
  const leaked = await page.evaluate((values) => {
    const storage = [localStorage, sessionStorage];
    return storage.some((store) =>
      Object.values(store).some((value) =>
        values.some((secret) => value.includes(secret)),
      ),
    );
  }, candidates);
  assert.equal(
    leaked,
    false,
    "API keys must not be persisted in browser storage",
  );
  for (const request of state.urls)
    assert.equal(
      candidates.some((key) => decodeURIComponent(request).includes(key)),
      false,
      "API keys must not be put into URLs",
    );
  for (const body of [...state.tests, ...state.saves])
    assert.ok(
      Object.keys(body).every((name) =>
        ["baseUrl", "model", "apiKey"].includes(name),
      ),
      "Settings requests belong only to the current identity",
    );
}

async function checkGuest(page) {
  await page.goto(url("/settings"));
  await page.getByRole("link", { name: "去登录", exact: true }).waitFor();
  assert.equal(await field(page, "apiKey").count(), 0);
  assert.match(
    await page
      .getByRole("link", { name: "去登录", exact: true })
      .getAttribute("href"),
    /#\/ai/,
  );
}
async function checkLearnerEntry(page, state, width) {
  await page.goto(url("/ai"));
  await page
    .getByRole("textbox", { name: "给 AI 发送消息", exact: true })
    .waitFor();
  await openAiAccount(page);
  await page
    .locator(".ai-account")
    .getByRole("link", { name: "AI 设置", exact: true })
    .click();
  await field(page, "baseUrl").waitFor();
  await valueIs(field(page, "baseUrl"), state.defaultBaseUrl);
  await valueIs(field(page, "model"), state.defaultModel);
  await valueIs(field(page, "apiKey"), "");
  assert.match(await page.locator("#main-content").innerText(), /站点默认/);
  for (const name of ["baseUrl", "model", "apiKey"]) {
    const geometry = await field(page, name).evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      size: parseFloat(getComputedStyle(element).fontSize),
    }));
    assert.ok(geometry.height >= 44);
    if (width < 700) assert.ok(geometry.size >= 16);
  }
  await field(page, "apiKey").fill(secret);
  await page.goto(url("/profile"));
  await page.locator('.profile-page a[href$="#/settings"]').first().click();
  await field(page, "baseUrl").waitFor();
  await valueIs(field(page, "apiKey"), "");
  await field(page, "apiKey").fill(secret);
  await page.reload();
  await valueIs(field(page, "apiKey"), "");
  assert.match(page.url(), /#\/settings$/);
  await page.screenshot({
    path: path.join(output, `${engine}-${width}-settings.png`),
  });
}
async function checkDraftTestAndSave(page, state) {
  await enter(page);
  await fillDraft(page);
  state.failTest = true;
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await page.getByText(/隔离回归：连接测试失败/).waitFor();
  assert.equal(state.tests.length, 1);
  assert.equal(state.saves.length, 0);
  assert.equal(state.saved, null);
  await valueIs(field(page, "apiKey"), secret);
  await valueIs(field(page, "baseUrl"), customUrl);
  state.failTest = false;
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await until(
    () => Promise.resolve(state.tests.length),
    (count) => count === 2,
    "Test connection request should be submitted",
  );
  await until(
    () =>
      page.getByRole("button", { name: "测试连接", exact: true }).isEnabled(),
    Boolean,
    "Connection test should finish",
  );
  assert.equal(state.saves.length, 0);
  assert.equal(state.saved, null);
  await valueIs(field(page, "apiKey"), secret);
  state.failSave = true;
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await page.getByText(/隔离回归：保存失败/).waitFor();
  await valueIs(field(page, "apiKey"), secret);
  await valueIs(field(page, "model"), customModel);
  state.failSave = false;
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await until(
    () => Promise.resolve(state.saves.length),
    (count) => count === 2,
    "Save retry should be submitted",
  );
  await valueIs(field(page, "apiKey"), "");
  assert.equal(state.saved.key, secret);
  assert.equal(state.saved.baseUrl, customUrl);
  assert.equal(state.saved.model, customModel);
  // Saving clears the key before ai.init refreshes its parallel requests.
  // Reload only after the complete save flow has settled.
  await page.getByText(/^设置已保存，后续 AI 请求/).waitFor();
  await until(
    () =>
      page.getByRole("button", { name: "保存设置", exact: true }).isEnabled(),
    Boolean,
    "Save and account refresh should finish before reload",
  );
  await page.reload();
  await field(page, "baseUrl").waitFor();
  await valueIs(field(page, "apiKey"), "");
  await valueIs(field(page, "baseUrl"), customUrl);
  assert.match(
    await page.locator("#main-content").innerText(),
    /个人配置|当前账号/,
  );
  assert.equal(
    (await page.locator("#main-content").innerText()).includes(secret),
    false,
  );
}
async function checkKeepKeyAndRestore(page, state) {
  await enter(page);
  await valueIs(field(page, "apiKey"), "");
  assert.ok(
    (await page.locator("#main-content").innerText()).includes(
      originalSecret.slice(-4),
    ),
  );
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await until(
    () => Promise.resolve(state.tests.length),
    (count) => count === 1,
    "Saved personal key should support testing without being entered again",
  );
  await until(
    () =>
      page.getByRole("button", { name: "测试连接", exact: true }).isEnabled(),
    Boolean,
    "Stored-key connection test should finish",
  );
  assert.ok(
    !state.tests[0].apiKey,
    "The frontend must never submit the masked hint as a key",
  );
  await field(page, "model").fill("fixture-changed-model");
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await until(
    () => Promise.resolve(state.saves.length),
    (count) => count === 1,
    "Save with unchanged key should complete",
  );
  await until(
    () =>
      page.getByRole("button", { name: "保存设置", exact: true }).isEnabled(),
    Boolean,
    "Save should finish",
  );
  assert.equal(state.saved.key, originalSecret);
  await page.getByRole("button", { name: "恢复站点默认", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "恢复站点默认",
    exact: true,
  });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.deletes, 0);
  await page.getByRole("button", { name: "恢复站点默认", exact: true }).click();
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "确认恢复", exact: true }).click();
  await until(
    () => Promise.resolve(state.deletes),
    (count) => count === 1,
    "Confirmed restore should delete only the personal configuration",
  );
  await dialog.waitFor({ state: "hidden" });
  await valueIs(field(page, "baseUrl"), state.defaultBaseUrl);
  await valueIs(field(page, "apiKey"), "");
  assert.equal(state.saved, null);
}
async function checkNativeForm(page, state, events) {
  await enter(page);
  const draft = { baseUrl: customUrl, model: customModel, apiKey: secret };
  await page.evaluate(
    ({ draft, events }) => {
      for (const [name, value] of Object.entries(draft)) {
        const element = document.querySelector(`input[name="${name}"]`);
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        ).set.call(element, value);
        if (events)
          element.dispatchEvent(new Event("change", { bubbles: true }));
      }
    },
    { draft, events },
  );
  if (events) {
    await page
      .getByRole("button", { name: "显示 API Key", exact: true })
      .click();
    assert.equal(await field(page, "apiKey").getAttribute("type"), "text");
    await valueIs(field(page, "apiKey"), secret);
    await page
      .getByRole("button", { name: "隐藏 API Key", exact: true })
      .click();
    assert.equal(await field(page, "apiKey").getAttribute("type"), "password");
  }
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await until(
    () => Promise.resolve(state.saves.length),
    (count) => count === 1,
    "Native form values should be read on save",
  );
  assert.deepEqual(state.saves[0], draft);
  await valueIs(field(page, "apiKey"), "");
  await page.goto(url("/profile"));
  await page.locator(".profile-page").waitFor();
  await enter(page);
  await valueIs(field(page, "apiKey"), "");
}

async function checkConfigurationUnavailable(page, state) {
  await enter(page);
  await page
    .getByText("当前部署尚未启用个人配置，请联系部署者。", { exact: true })
    .waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "测试连接", exact: true })
      .isEnabled(),
    false,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "保存设置", exact: true })
      .isEnabled(),
    false,
  );
  await page.goto(url("/ai"));
  const message = page.getByRole("textbox", {
    name: "给 AI 发送消息",
    exact: true,
  });
  await message.waitFor();
  assert.equal(
    await message.isEnabled(),
    true,
    "Unavailable personal storage must not disable the site default service",
  );
  state.saved = { baseUrl: customUrl, model: customModel, key: originalSecret };
  await enter(page);
  const restore = page.getByRole("button", {
    name: "恢复站点默认",
    exact: true,
  });
  assert.equal(
    await restore.isEnabled(),
    true,
    "Existing settings may be removed even when encryption setup is unavailable",
  );
  await restore.click();
  const dialog = page.getByRole("dialog", {
    name: "恢复站点默认",
    exact: true,
  });
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "确认恢复", exact: true }).click();
  await until(
    () => Promise.resolve(state.deletes),
    (count) => count === 1,
    "Reset should remain usable",
  );
  await dialog.waitFor({ state: "hidden" });
  assert.equal(state.saved, null);
  assert.equal(state.saves.length, 0);
  assert.equal(state.tests.length, 0);
}

async function checkPersonalEnablesAi(page, state) {
  await enter(page);
  assert.match(await page.locator("#main-content").innerText(), /尚未配置/);
  await fillDraft(page);
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await until(
    () => Promise.resolve(state.saves.length),
    (count) => count === 1,
    "A learner may configure AI when the site has no default key",
  );
  await valueIs(field(page, "apiKey"), "");
  await page.goto(url("/ai"));
  const message = page.getByRole("textbox", {
    name: "给 AI 发送消息",
    exact: true,
  });
  await message.waitFor();
  assert.equal(
    await message.isEnabled(),
    true,
    "The personal provider should enable this account's AI input",
  );
  assert.equal(state.saved.key, secret);
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  const response = await fetch(site.href, {
    signal: AbortSignal.timeout(8000),
  });
  assert.ok(
    response.ok,
    "The preview must be available before browser tests start",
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
      { width: 1440, height: 1000 },
    ]) {
      for (const test of [
        {
          name: "guest-settings-login-guide",
          run: checkGuest,
          options: { authenticated: false },
        },
        {
          name: "learner-entry-default-and-responsive-fields",
          run: checkLearnerEntry,
        },
        {
          name: "draft-test-failure-save-and-secret-clearing",
          run: checkDraftTestAndSave,
        },
        {
          name: "unchanged-key-and-confirmed-personal-reset",
          run: checkKeepKeyAndRestore,
          options: {
            defaultConfigured: false,
            saved: {
              baseUrl: customUrl,
              model: customModel,
              key: originalSecret,
            },
          },
        },
        {
          name: "native-autofill-without-events",
          run: (page, state) => checkNativeForm(page, state, false),
        },
        {
          name: "native-autofill-with-change-only",
          run: (page, state) => checkNativeForm(page, state, true),
        },
        {
          name: "unavailable-storage-keeps-default-service-and-reset",
          run: checkConfigurationUnavailable,
          options: { configurationAvailable: false },
        },
        {
          name: "personal-provider-enables-ai-without-site-default",
          run: checkPersonalEnablesAi,
          options: { defaultConfigured: false },
        },
      ].filter((test) => !filter || test.name.includes(filter))) {
        const context = await browser.newContext({
          viewport,
          serviceWorkers: "block",
          isMobile: viewport.width < 700,
          hasTouch: viewport.width < 700,
        });
        const page = await context.newPage();
        page.setDefaultTimeout(12000);
        const state = await installFixture(page, test.options);
        try {
          await test.run(page, state, viewport.width);
          await noStoredSecret(page, state);
          assert.deepEqual(state.unexpected, []);
          assert.deepEqual(state.errors, []);
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            "Settings must not overflow horizontally",
          );
          results.push({
            width: viewport.width,
            name: test.name,
            ok: true,
            testRequests: state.tests.length,
            saveRequests: state.saves.length,
            deleteRequests: state.deletes,
          });
          console.log(
            `PASS ai settings ${engine} ${viewport.width} ${test.name}`,
          );
        } catch (error) {
          await field(page, "apiKey")
            .evaluateAll((elements) =>
              elements.forEach((element) => {
                element.type = "password";
              }),
            )
            .catch(() => {});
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
            `FAIL ai settings ${engine} ${viewport.width} ${test.name}: ${error.message}`,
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
  assert.ok(results.length, "Filter must match at least one case");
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
