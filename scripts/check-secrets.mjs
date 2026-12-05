import { execFileSync } from "node:child_process";
import { readFile, lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rules = [
  ["provider-key", /\bsk-[A-Za-z0-9_-]{24,}\b/g],
  [
    "github-token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g,
  ],
  ["aws-access-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["private-key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g],
  [
    "credential-literal",
    /\b(?:AI_API_KEY|ADMIN_PASSWORD|AI_CONFIG_ENCRYPTION_KEY|BACKUP_ENCRYPTION_KEY|adminPassword|backupPassword)\s*[:=]\s*["']([^"'\r\n]{12,})["']/g,
  ],
];
function inspect(text, filename = "") {
  const matches = [];
  for (const [rule, pattern] of rules) {
    pattern.lastIndex = 0;
    for (const value of text.matchAll(pattern)) {
      if (
        rule === "credential-literal" &&
        /^(?:synthetic-|fixture-|test-|example-|your-|replace-|x+$)/i.test(
          value[1],
        )
      )
        continue;
      if (
        rule === "credential-literal" &&
        /\.test\.[cm]?[jt]s$/.test(filename) &&
        /(?:^|[-_])test(?:[-_]|$)/i.test(value[1])
      )
        continue;
      const line = text.slice(0, value.index).split("\n").length;
      matches.push({ rule, line });
    }
  }
  return matches;
}
if (process.argv.includes("--self-test")) {
  assert.equal(inspect("sk-" + "a9B2c6D0".repeat(5))[0]?.rule, "provider-key");
  assert.equal(inspect("ghp_" + "x".repeat(36))[0]?.rule, "github-token");
  assert.equal(inspect("Authorization: Bearer $AI_API_KEY").length, 0);
}
// Never read .env.local or compare against credentials from a developer's environment.
const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { cwd: root, encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);
const findings = [];
let checked = 0;
for (const name of new Set(files)) {
  const absolute = path.resolve(root, name);
  if (!absolute.startsWith(root + path.sep))
    throw new Error("Git returned an out-of-workspace path");
  const stat = await lstat(absolute).catch(() => null);
  if (!stat || !stat.isFile()) continue;
  const normalized = name.replaceAll("\\", "/");
  if (
    (/(?:^|\/)\.env(?:\.|$)/.test(normalized) &&
      !normalized.endsWith(".env.example")) ||
    /(?:^|\/)(?:server\/data|private)(?:\/|$)|\.(?:dump|sqlite|sqlite3|p12|pfx)$|\.private\.(?:local|env|json)$/.test(
      normalized,
    )
  ) {
    findings.push({ file: name, rule: "private-file", line: 0 });
    continue;
  }
  const data = await readFile(absolute);
  if (data.includes(0)) continue;
  checked++;
  for (const value of inspect(data.toString("utf8"), name))
    findings.push({ file: name, ...value });
}
console.log(JSON.stringify({ checkedFiles: checked, findings }));
if (findings.length) process.exitCode = 1;
