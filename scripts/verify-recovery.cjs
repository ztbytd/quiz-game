// Recovery UI acceptance; every account/API response is synthetic.
const { chromium, webkit } = require("playwright"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const root = path.resolve(__dirname, ".."),
  bank = JSON.parse(
    fs.readFileSync(path.join(root, "src/data/bank.json"), "utf8"),
  );
const site = new URL(process.env.BASE_URL || "http://127.0.0.1:4176/quiz/");
site.hash = site.search = "";
if (!site.pathname.endsWith("/")) site.pathname += "/";
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium",
  filter = process.argv.find((a) => a.startsWith("--filter="))?.slice(9) || "";
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe",
  output = path.join(root, "test-results/recovery");
const secret = "synthetic-recovery-password-42!",
  code = "synthetic-recovery-code";
const field = (page, name) => page.locator(`input[name="${name}"]`),
  pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(read, predicate, message) {
  let value;
  const end = Date.now() + 6000;
  do {
    value = await read();
    if (predicate(value)) return value;
    await pause(25);
  } while (Date.now() < end);
  assert.ok(predicate(value), message);
}
async function fixture(page) {
  const state = { calls: [], success: false, unexpected: [], errors: [] };
  page.on("pageerror", (e) => state.errors.push(e.message));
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
      status = 401;
      data = { error: "请先登录" };
    } else if (endpoint === "/auth/recover" && method === "POST") {
      state.calls.push(req.postDataJSON());
      assert.equal(parsed.search, "");
      status = state.success ? 200 : 400;
      data = state.success
        ? { ok: true }
        : { error: "恢复信息无效或已过期，请联系部署者重新核实。" };
    } else {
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
async function enter(page) {
  await page.goto(site.href + "#/recover");
  await field(page, "newPassword").waitFor();
}
async function fillNative(page) {
  await page.evaluate(
    ({ secret, code }) => {
      for (const [name, value] of Object.entries({
        username: "recovery_fixture",
        code,
        newPassword: secret,
      })) {
        const input = document.querySelector(`input[name="${name}"]`);
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        ).set.call(input, value);
      }
    },
    { secret, code },
  );
}
async function nativeToggle(page, state) {
  await enter(page);
  await fillNative(page);
  await page.getByRole("button", { name: "显示新密码", exact: true }).click();
  assert.equal(await field(page, "newPassword").getAttribute("type"), "text");
  assert.equal(
    await field(page, "newPassword").inputValue(),
    secret,
    "Showing a native-autofilled password preserves its value",
  );
  await page.getByRole("button", { name: "隐藏新密码", exact: true }).click();
  assert.equal(await field(page, "newPassword").inputValue(), secret);
  assert.equal(state.calls.length, 0);
}
async function failedNativeThenSuccess(page, state) {
  await enter(page);
  await fillNative(page);
  await page.getByRole("button", { name: "重设密码", exact: true }).click();
  await page.getByRole("alert").waitFor();
  assert.deepEqual(state.calls[0], {
    username: "recovery_fixture",
    code,
    newPassword: secret,
  });
  assert.equal(await field(page, "newPassword").inputValue(), secret);
  assert.equal(await field(page, "code").inputValue(), code);
  const error = await page.getByRole("alert").innerText();
  await field(page, "username").fill("unknown_fixture");
  await field(page, "code").fill("unknown-code");
  await page.getByRole("button", { name: "重设密码", exact: true }).click();
  await until(
    () => state.calls.length,
    (n) => n === 2,
    "The user can retry explicitly",
  );
  assert.equal(
    await page.getByRole("alert").innerText(),
    error,
    "Unknown users and invalid codes use the same public feedback",
  );
  assert.equal(await field(page, "newPassword").inputValue(), secret);
  state.success = true;
  await page.getByRole("button", { name: "重设密码", exact: true }).click();
  await page.getByText("密码已重设，旧登录已退出。", { exact: true }).waitFor();
  assert.equal(
    await page.locator('input[name="newPassword"],input[name="code"]').count(),
    0,
  );
  assert.equal(
    (await page.locator("#main-content").innerText()).includes(secret),
    false,
  );
  assert.equal(
    await page.evaluate(
      (value) =>
        Object.values(localStorage)
          .concat(Object.values(sessionStorage))
          .some((x) => x.includes(value)),
      secret,
    ),
    false,
  );
  await page.getByRole("button", { name: "返回登录", exact: true }).click();
  await page
    .getByRole("heading", { name: "登录 AI 学习空间", exact: true })
    .waitFor();
}
async function validationAndLayout(page, state, width, height) {
  await enter(page);
  await field(page, "username").fill("recovery_fixture");
  await field(page, "code").fill(code);
  await field(page, "newPassword").fill("short");
  await page.getByRole("button", { name: "重设密码", exact: true }).click();
  assert.equal(state.calls.length, 0);
  assert.equal(
    await field(page, "newPassword").evaluate((el) => el.validity.tooShort),
    true,
  );
  await field(page, "newPassword").fill(secret);
  const inputStyle = await field(page, "newPassword").evaluate((el) => ({
    font: parseFloat(getComputedStyle(el).fontSize),
    width: el.getBoundingClientRect().width,
    color: getComputedStyle(el).webkitTextFillColor,
  }));
  assert.ok(inputStyle.font >= 16 && inputStyle.width > 100);
  assert.notEqual(inputStyle.color, "rgba(0, 0, 0, 0)");
  const button = page.getByRole("button", { name: "重设密码", exact: true });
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
        ["native-autofill-show-hide", nativeToggle],
        [
          "failed-retry-uniform-error-and-success-clear",
          failedNativeThenSuccess,
        ],
      ])
        cases.push({ name, run, viewport });
    for (const viewport of [
      { width: 768, height: 900 },
      { width: 390, height: 568 },
    ])
      cases.push({
        name: "validation-and-responsive-controls",
        run: validationAndLayout,
        viewport,
      });
    for (const test of cases.filter(
      (item) => !filter || item.name.includes(filter),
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
          requests: state.calls.length,
        });
        console.log(
          `PASS recovery ${engine} ${test.viewport.width} ${test.name}`,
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
          unexpected: state.unexpected,
          pageErrors: state.errors,
        });
        process.exitCode = 1;
        console.log(
          `FAIL recovery ${engine} ${test.viewport.width} ${test.name}: ${error.message}`,
        );
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  const report = {
    ok: results.length > 0 && results.every((x) => x.ok),
    browser: engine,
    base: site.href,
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
