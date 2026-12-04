// Every API is intercepted in fresh browser storage. No real writes or model calls.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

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
const output = path.join(root, "test-results", "generic-preparation");
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const privateIdentity = /叶正雄|中软国际|皓峰通讯|八爪鱼大数据/;
const resumePage = /第\s*[\d、,，–—-]+\s*页/;
const fixedResults =
  /70%[^\n]{0,5}99%|9000\+?\s*行|19\s*个接口|10000\+?\s*日活/;
const note = "旧清单 ID 的合成笔记：先说明概念，再结合示例讲清边界。";
const revision = JSON.parse(
  fs.readFileSync(
    path.join(root, "server/content-revisions/2026.12.04-general.1.json"),
    "utf8",
  ),
);
function oldPublicBank() {
  const old = structuredClone(bank);
  old.version = "2026.11.23-quality.2";
  const changed = new Set();
  for (const patch of revision.patches) {
    const item = old[patch.entity].find((entry) => entry.id === patch.id);
    assert.ok(item, `Known legacy entity ${patch.entity}:${patch.id}`);
    const parent = patch.path
      .slice(0, -1)
      .reduce((value, key) => value[key], item);
    parent[patch.path.at(-1)] = structuredClone(patch.before);
    if (patch.entity === "questions") changed.add(item.id);
  }
  for (const item of old.questions)
    if (changed.has(item.id))
      item.version = Math.max(1, (item.version || 1) - 1);
  return old;
}

async function installFixture(page) {
  const state = {
    unexpected: [],
    errors: [],
    offline: false,
    offlineRequests: 0,
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const parsed = new URL(request.url());
    const endpoint = parsed.pathname.match(/\/api\/v1(\/.*)$/)?.[1];
    const method = request.method();
    if (
      !endpoint &&
      ["GET", "HEAD"].includes(method) &&
      parsed.origin === site.origin
    )
      return route.continue();
    if (method !== "GET" && method !== "HEAD") {
      state.unexpected.push({ method, endpoint: endpoint || parsed.pathname });
      return route.abort("blockedbyclient");
    }
    if (endpoint && state.offline) {
      state.offlineRequests++;
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: "隔离回归：公共 API 暂时不可用" }),
      });
    }
    let status = 200;
    let data;
    if (endpoint === "/me") {
      status = 401;
      data = { error: "隔离回归使用访客学习空间" };
    } else if (endpoint === "/content/manifest")
      data = { release: "generic-fixture", schemaVersion: 1, bank };
    else if (
      ["/my/questions", "/runs", "/notes", "/conversations"].includes(endpoint)
    )
      data = { items: [] };
    else if (endpoint === "/usage")
      data = { consumed: 0, reserved: 0, limit: 300000 };
    else {
      state.unexpected.push({ method, endpoint: endpoint || request.url() });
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
async function openLanguage(page) {
  const item = page.locator('[data-coverage-id="language"]');
  await item.waitFor();
  if (!(await item.evaluate((element) => element.open)))
    await item.locator("summary").click();
  return item;
}
async function valueIs(locator, expected) {
  await locator.waitFor();
  await locator
    .page()
    .waitForFunction(
      ({ selector, value }) =>
        document.querySelector(selector)?.value === value,
      { selector: "#evidence-language", value: expected },
    );
  assert.equal(await locator.inputValue(), expected);
}
async function genericCopy(page) {
  const body = await page.locator("#main-content").innerText();
  assert.doesNotMatch(body, privateIdentity);
  assert.doesNotMatch(body, /简历对照|简历依据|简历专项|简历补查/);
  assert.doesNotMatch(body, resumePage);
  assert.doesNotMatch(body, fixedResults);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
}
async function run(page, width, state) {
  const checks = [];
  await page.goto(url("/resume?source=legacy#guide"));
  await page
    .getByRole("heading", { level: 1, name: "面试清单", exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).hash, "#/prepare?source=legacy#guide");
  assert.match(await page.title(), /^面试清单/);
  assert.equal(await page.locator(".evidence-item").count(), 30);
  await genericCopy(page);
  checks.push("legacy-route-preserves-query-and-hash");

  const search = page.getByRole("searchbox", {
    name: "搜索面试清单",
    exact: true,
  });
  const filter = page.getByRole("combobox", {
    name: "筛选面试清单",
    exact: true,
  });
  await search.fill("JavaScript");
  await page.locator('[data-coverage-id="language"]').waitFor();
  assert.ok((await page.locator(".evidence-item").count()) < 30);
  await search.fill("没有任何主题匹配的隔离回归词");
  await page
    .getByRole("heading", { name: "没有匹配的主题", exact: true })
    .waitFor();
  assert.equal(await page.locator(".evidence-item").count(), 0);
  await page.getByRole("button", { name: "查看全部", exact: true }).click();
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator(".evidence-item").count(), 30);
  await filter.selectOption("verify");
  const important = await page.locator(".evidence-item").count();
  assert.ok(important > 0 && important < 30);
  assert.equal(
    await page.locator(".evidence-item .verify-label").count(),
    important,
  );
  await filter.selectOption("all");
  checks.push("local-search-empty-state-and-important-filter");

  let language = await openLanguage(page);
  assert.ok(await language.getByText("考查范围", { exact: true }).isVisible());
  await genericCopy(page);
  await language.locator("#evidence-language").fill(note);
  await filter.selectOption("recorded");
  assert.equal(await page.locator(".evidence-item").count(), 1);
  await valueIs(page.locator("#evidence-language"), note);
  await page.reload();
  await page
    .getByRole("heading", { level: 1, name: "面试清单", exact: true })
    .waitFor();
  language = await openLanguage(page);
  await valueIs(language.locator("#evidence-language"), note);
  await page.goto(url("/"));
  await page.locator(".daily-hero").waitFor();
  await page.goto(url("/prepare"));
  language = await openLanguage(page);
  await valueIs(language.locator("#evidence-language"), note);
  checks.push("existing-coverage-id-note-survives-reload-and-reentry");

  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({
    path: path.join(output, `${engine}-${width}-prepare.png`),
  });
  const practice = language.locator(".linked-chains a").first();
  const target = await practice.getAttribute("href");
  assert.match(target, /practice\?mode=oral&chain=/);
  await practice.click();
  await page.locator(".question-prompt").waitFor();
  assert.ok(
    (await page.locator(".question-prompt").innerText()).trim().length > 10,
  );
  assert.ok(new URL(page.url()).hash.startsWith("#/practice?"));
  checks.push("linked-oral-practice-still-opens");

  await page.goto(url("/"));
  await page.locator(".subject-card").first().waitFor();
  assert.deepEqual(await page.locator(".subject-card h3").allTextContents(), [
    "JavaScript 核心",
    "Vue 生态",
    "React 生态",
    "计算机网络",
  ]);
  await page.screenshot({
    path: path.join(output, `${engine}-${width}-home.png`),
  });
  await page.goto(url("/profile"));
  await page.getByRole("link", { name: "面试准备清单" }).click();
  await page
    .getByRole("heading", { level: 1, name: "面试清单", exact: true })
    .waitFor();
  language = await openLanguage(page);
  await valueIs(language.locator("#evidence-language"), note);
  await genericCopy(page);
  checks.push("general-home-topics-and-profile-entry");

  // Seed a previous public cache only after IndexedDB is open, then make APIs
  // unavailable before reloading. Learning notes stay in their original store.
  const legacy = oldPublicBank();
  assert.ok(resumePage.test(legacy.coverage[0].basis));
  await page.evaluate(async (old) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("zhixu-content-v1", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction("content", "readwrite");
        transaction.objectStore("content").put(old, "public");
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }, legacy);
  state.offline = true;
  await page.reload();
  await page
    .getByRole("heading", { level: 1, name: "面试清单", exact: true })
    .waitFor();
  language = await openLanguage(page);
  await valueIs(language.locator("#evidence-language"), note);
  assert.ok(
    (await language.innerText()).includes(
      bank.coverage.find((item) => item.id === "language").basis,
    ),
  );
  await genericCopy(page);
  assert.equal(await page.locator(".evidence-item").count(), 30);
  assert.ok(
    state.offlineRequests > 0,
    "The legacy cache check runs while the API is unavailable",
  );
  checks.push("legacy-public-cache-offline-generalizes-and-preserves-note");
  return checks;
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  assert.equal(bank.version, "2026.12.04-general.1");
  assert.equal(bank.questions.length, 1011);
  assert.equal(bank.coverage.length, 30);
  assert.doesNotMatch(JSON.stringify(bank.questions), privateIdentity);
  for (const item of bank.coverage) {
    const copy = [item.title, item.basis, item.before, item.evidence].join(" ");
    assert.doesNotMatch(copy, resumePage, item.id);
    assert.doesNotMatch(copy, fixedResults, item.id);
  }
  const response = await fetch(site.href, {
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(response.ok, `Static preview unavailable (${response.status})`);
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
    for (const width of [390, 1440]) {
      const context = await browser.newContext({
        viewport: { width, height: width < 700 ? 844 : 1000 },
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const state = await installFixture(page);
      try {
        const checks = await run(page, width, state);
        assert.deepEqual(state.unexpected, []);
        assert.deepEqual(state.errors, []);
        results.push({
          width,
          ok: true,
          checks,
          offlineApiRequests: state.offlineRequests,
        });
        console.log(
          `PASS generic preparation ${engine} ${width} (${checks.length} checks)`,
        );
      } catch (error) {
        const screenshot = path.join(output, `${engine}-${width}-failure.png`);
        await page.screenshot({ path: screenshot }).catch(() => {});
        results.push({
          width,
          ok: false,
          error: error.message,
          unexpected: state.unexpected,
          pageErrors: state.errors,
          screenshot,
        });
        console.log(
          `FAIL generic preparation ${engine} ${width}: ${error.message}`,
        );
        process.exitCode = 1;
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  const report = {
    ok: results.every((result) => result.ok),
    browser: engine,
    base: site.href,
    mockedApi: true,
    realAccountWrites: 0,
    modelCalls: 0,
    results,
  };
  fs.writeFileSync(
    path.join(output, `results-${engine}.json`),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
