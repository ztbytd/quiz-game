import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  symlink,
  lstat,
  unlink,
  rm,
  readFile,
  stat,
  writeFile,
  realpath,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const taskRoot = path.join(root, "test-results", "clean-start");
const runtime = path.join(taskRoot, "run-" + randomUUID());
const build = path.resolve(root, process.env.CLEAN_START_DIST || "dist");
if (Number(process.versions.node.split(".")[0]) !== 24)
  throw new Error("Clean-start verification requires Node.js 24");
assert.ok(
  existsSync(path.join(build, "index.html")),
  "Build the frontend before clean-start verification",
);
await mkdir(runtime, { recursive: true });
const forbidden = (relative) =>
  /(?:^|\/)(?:\.env[^/]*|private|node_modules|\.git)(?:\/|$)|\.private\.|\.test\.ts$|\.(?:dump|sqlite|sqlite3)$/.test(
    relative,
  ) ||
  relative === "server/data" ||
  relative.startsWith("server/data/");
for (const folder of ["server", "packages", "src"])
  await cp(path.join(root, folder), path.join(runtime, folder), {
    recursive: true,
    filter: (source) =>
      !forbidden(path.relative(root, source).replaceAll("\\", "/")),
  });
await cp(path.join(root, "package.json"), path.join(runtime, "package.json"));
await cp(build, path.join(runtime, "dist"), {
  recursive: true,
  filter: (source) =>
    !forbidden(path.relative(build, source).replaceAll("\\", "/")),
});
await symlink(
  path.join(root, "node_modules"),
  path.join(runtime, "node_modules"),
  process.platform === "win32" ? "junction" : "dir",
);
assert.equal(existsSync(path.join(runtime, "server", ".env.local")), false);
assert.equal(existsSync(path.join(runtime, "server", "data")), false);

let apiProcess, browser, apiPort;
let modelCalls = 0,
  apiLogs = "";
const staticRoot = path.join(runtime, "dist");
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};
const web = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (pathname.startsWith("/quiz/api/")) {
      if (
        /\/messages$|\/generations$|\/memory\/build$|\/capabilities\/.*test/.test(
          pathname,
        ) &&
        req.method === "POST"
      )
        modelCalls++;
      const proxy = httpRequest(
        {
          hostname: "127.0.0.1",
          port: apiPort,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (upstream) => {
          res.writeHead(upstream.statusCode || 502, upstream.headers);
          upstream.pipe(res);
        },
      );
      proxy.on("error", () => {
        res.writeHead(503);
        res.end();
      });
      req.pipe(proxy);
      return;
    }
    if (!pathname.startsWith("/quiz/")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const file = path.resolve(
      staticRoot,
      decodeURIComponent(pathname.slice(6)) || "index.html",
    );
    if (!file.startsWith(staticRoot + path.sep)) {
      res.writeHead(400);
      res.end();
      return;
    }
    const target = (await stat(file).catch(() => null))?.isFile()
      ? file
      : path.join(staticRoot, "index.html");
    res.writeHead(200, {
      "Content-Type": mime[path.extname(target)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(await readFile(target));
  } catch {
    res.writeHead(500);
    res.end();
  }
});
await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + web.address().port;
const apiBase = origin + "/quiz/api/v1";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const safeEnvironmentNames = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "CI",
  "LANG",
  "LC_ALL",
  "TZ",
  "PLAYWRIGHT_BROWSERS_PATH",
  "CHROME_PATH",
];
const cleanEnv = Object.fromEntries(
  safeEnvironmentNames
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]]),
);
async function stopApi() {
  const child = apiProcess;
  apiProcess = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(5000),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}
async function startApi(extra = {}) {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  apiPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  apiLogs = "";
  apiProcess = spawn(process.execPath, ["server/index.ts"], {
    cwd: runtime,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...cleanEnv,
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(apiPort),
      APP_ORIGIN: origin,
      LOCAL_DATABASE_PATH: path.join(runtime, "server", "data"),
      SERVICE_ROLE: "api",
      AI_DAILY_TOKENS: "0",
      LEARNING_SYNC_ENABLED: "false",
      ...extra,
    },
  });
  apiProcess.stdout.on("data", (value) => {
    apiLogs += value;
  });
  apiProcess.stderr.on("data", (value) => {
    apiLogs += value;
  });
  for (let index = 0; index < 200; index++) {
    if (apiProcess.exitCode !== null || apiProcess.signalCode !== null)
      throw new Error("Isolated native API exited: " + apiLogs.slice(-1200));
    try {
      if (
        (
          await fetch(apiBase + "/health", {
            signal: AbortSignal.timeout(1000),
          })
        ).ok
      )
        return;
    } catch {}
    await sleep(100);
  }
  throw new Error("Isolated native API did not become ready");
}
async function json(route, { method = "GET", body, identity } = {}) {
  const response = await fetch(apiBase + route, {
    method,
    headers: {
      Origin: origin,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(identity
        ? { Cookie: identity.cookie, "X-CSRF-Token": identity.csrf }
        : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  assert.ok(response.ok, `${method} ${route}: HTTP ${response.status}`);
  const data = await response.json();
  return { data, cookie: response.headers.getSetCookie()[0]?.split(";")[0] };
}
let result;
try {
  await startApi();
  assert.equal((await fetch(apiBase + "/me")).status, 401);
  const manifest = await json("/content/manifest");
  assert.ok(manifest.data.bank.questions.length > 0);
  console.log("PASS clean-start empty-configuration");
  await stopApi();

  // All credentials here are newly generated synthetic values, never developer configuration.
  const adminName = "clean_admin",
    adminPassword = "synthetic-admin-" + randomUUID(),
    learnerName = "clean_learner",
    learnerPassword = "synthetic-learner-" + randomUUID(),
    encryptionKey = randomBytes(32).toString("base64"),
    apiKey = "synthetic-clean-key-" + randomUUID();
  const configured = {
    ADMIN_USERNAME: adminName,
    ADMIN_PASSWORD: adminPassword,
    AI_CONFIG_ENCRYPTION_KEY: encryptionKey,
    AI_DAILY_TOKENS: "100000",
  };
  await startApi(configured);
  const adminLogin = await json("/auth/login", {
    method: "POST",
    body: { username: adminName, password: adminPassword },
  });
  assert.equal(adminLogin.data.user.role, "admin");
  const admin = { cookie: adminLogin.cookie, csrf: adminLogin.data.csrf };
  const invite = await json("/admin/invitations", {
    method: "POST",
    body: {},
    identity: admin,
  });
  const registration = await json("/auth/register", {
    method: "POST",
    body: {
      username: learnerName,
      password: learnerPassword,
      invitation: invite.data.invitation,
    },
  });
  assert.equal(registration.data.user.role, "learner");
  const learner = { cookie: registration.cookie, csrf: registration.data.csrf };
  await json("/ai-settings", {
    method: "PUT",
    identity: learner,
    body: {
      baseUrl: "https://example.com/v1",
      model: "synthetic-model",
      apiKey,
    },
  });
  const settings = await json("/ai-settings", { identity: learner });
  assert.equal(settings.data.hasKey, true);
  assert.equal(settings.data.source, "personal");
  assert.equal(JSON.stringify(settings.data).includes(apiKey), false);
  assert.equal("apiKey" in settings.data, false);
  console.log("PASS clean-start admin-invitation-personal-settings");
  await stopApi();
  await startApi(configured);
  const again = await json("/auth/login", {
    method: "POST",
    body: { username: learnerName, password: learnerPassword },
  });
  const restored = await json("/ai-settings", {
    identity: { cookie: again.cookie, csrf: again.data.csrf },
  });
  assert.equal(restored.data.hasKey, true);
  assert.equal(JSON.stringify(restored.data).includes(apiKey), false);
  assert.equal(
    again.data.capabilities.learningSync,
    undefined,
    "Sync remains disabled until restore safeguards are enabled",
  );
  console.log("PASS clean-start native-restart-persistence");

  const windowsChrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
  const executablePath =
    process.env.CHROME_PATH ||
    (existsSync(windowsChrome) ? windowsChrome : undefined);
  browser = await chromium.launch({
    headless: true,
    env: cleanEnv,
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "allow",
  });
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/quiz/#/library");
  await page.locator(".topic-tile").first().waitFor();
  await page
    .waitForFunction(() => !!navigator.serviceWorker.controller, {
      timeout: 20000,
    })
    .catch(async () => {
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    });
  await page.locator(".topic-tile").first().waitFor();
  await context.setOffline(true);
  await page.reload();
  await page.locator(".topic-tile").first().waitFor();
  assert.ok((await page.locator(".topic-tile").count()) > 0);
  assert.deepEqual(errors, []);
  assert.equal(modelCalls, 0);
  result = {
    ok: true,
    node: process.versions.node,
    emptyConfiguration: true,
    adminBootstrap: true,
    invitationRegistration: true,
    personalSettingMasked: true,
    restartPersistence: true,
    publicOffline: true,
    modelCalls: 0,
    productionDataReads: 0,
  };
  console.log(JSON.stringify(result));
  await writeFile(
    path.join(taskRoot, "result.json"),
    JSON.stringify(result, null, 2),
  );
} finally {
  await browser?.close();
  await stopApi();
  await new Promise((resolve) => web.close(resolve));
  const resolved = await realpath(runtime),
    parent = await realpath(taskRoot),
    workspace = await realpath(root);
  if (
    !resolved.startsWith(parent + path.sep) ||
    !parent.startsWith(workspace + path.sep) ||
    !path.basename(resolved).startsWith("run-")
  )
    throw new Error("Unsafe clean-start cleanup target");
  const dependencies = path.join(resolved, "node_modules");
  if ((await lstat(dependencies).catch(() => null))?.isSymbolicLink())
    await unlink(dependencies);
  if (result?.ok) await rm(resolved, { recursive: true, force: true });
}
