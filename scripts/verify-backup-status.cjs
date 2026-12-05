const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const bank = require("../src/data/bank.json");
const url = new URL(process.env.BASE_URL || "http://127.0.0.1:4176/quiz/");
const useWebkit = process.argv.includes("--webkit");
const chrome =
  process.env.CHROME_PATH ||
  "C:/Program Files/Google/Chrome/Application/chrome.exe";
async function main() {
  const browser = await (useWebkit ? webkit : chromium).launch(
    !useWebkit && fs.existsSync(chrome) ? { executablePath: chrome } : {},
  );
  const results = [];
  try {
    for (const [role, supported, width] of [
      ["admin", true, 390],
      ["admin", true, 1440],
      ["admin", false, 768],
      ["learner", true, 390],
    ]) {
      const context = await browser.newContext({
        serviceWorkers: "block",
        viewport: { width, height: 800 },
      });
      let count = 0;
      const errors = [];
      try {
        const page = await context.newPage();
        page.on("pageerror", (e) => errors.push(e.message));
        await page.route("**/api/v1/**", async (route) => {
          const endpoint = new URL(route.request().url()).pathname.split(
            "/api/v1",
          )[1];
          let data;
          if (endpoint === "/me")
            data = {
              user: { id: "backup-fixture", username: "backup-fixture", role },
              csrf: "fixture",
              capabilities: supported ? { backupStatus: 1 } : {},
            };
          else if (endpoint === "/content/manifest")
            data = { release: "1", schemaVersion: 1, bank };
          else if (endpoint === "/usage")
            data = { consumed: 0, reserved: 0, limit: 1000 };
          else if (endpoint === "/admin/backup-status") {
            count++;
            data =
              count === 1
                ? {
                    configured: true,
                    mode: "same-server",
                    state: "succeeded",
                    stale: false,
                    retention: 14,
                    lastSuccessAt: "2026-12-01T10:00:00Z",
                    restore: {
                      status: "verified",
                      checkedAt: "2026-12-01T10:00:00Z",
                      seconds: 12.2,
                      originalTablesVerified: 31,
                      personalKeysVerified: 1,
                    },
                  }
                : {
                    configured: true,
                    mode: "same-server",
                    state: "failed",
                    stale: false,
                    lastError: "演练失败，请检查备份任务。",
                  };
          } else if (
            endpoint === "/conversations" ||
            endpoint === "/my/questions" ||
            endpoint === "/admin/candidates" ||
            endpoint === "/admin/releases"
          )
            data = { items: [] };
          else {
            errors.push("Unexpected fixture request: " + endpoint);
            return route.fulfill({
              status: 404,
              json: { error: "Unknown fixture endpoint" },
            });
          }
          await route.fulfill({ json: data });
        });
        await page.goto(url.href + "#/admin");
        if (role === "admin")
          await page.getByRole("button", { name: "创建邀请码" }).waitFor();
        else await page.getByText("需要维护账号登录。").waitFor();
        const card = page.getByRole("region", { name: "服务器备份" });
        if (role === "admin" && supported) {
          await card.getByText("备份正常").waitFor();
          assert.match(await card.innerText(), /31 张表/);
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            true,
          );
          await card.getByRole("button", { name: "刷新状态" }).click();
          await card.getByRole("alert").waitFor();
          assert.equal(count, 2);
        } else {
          assert.equal(await card.count(), 0);
          assert.equal(count, 0);
        }
        assert.deepEqual(errors, []);
        results.push({ role, supported, width, passed: true });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  const folder = path.join(__dirname, "../test-results/backup-status");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, useWebkit ? "webkit.json" : "chromium.json"),
    JSON.stringify(results),
  );
  console.log(JSON.stringify(results));
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
