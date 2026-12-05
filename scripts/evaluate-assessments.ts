// Explicit paid evaluation, public synthetic data only. This file never runs in normal CI.
import { existsSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { provider } from "../server/provider.ts";
import { tokenLimitField } from "../server/provider-defaults.ts";
import {
  assessmentCases,
  spokenCases,
} from "../packages/quality/assessment-cases.ts";
import { evaluateAssessments } from "../packages/quality/assessment-evaluation.ts";

const args = process.argv.slice(2),
  allowed = new Set([
    "--live",
    "--max-calls",
    "--token-budget",
    "--output",
    "--ids",
    "--list",
    "--spoken",
  ]),
  values: Record<string, string> = {};
for (let index = 0; index < args.length; index++) {
  const flag = args[index]!;
  if (!allowed.has(flag)) throw new Error("Unknown evaluation flag");
  if (flag === "--live" || flag === "--list" || flag === "--spoken") {
    values[flag] = "true";
    continue;
  }
  const value = args[++index];
  if (!value || value.startsWith("--"))
    throw new Error("Missing evaluation flag value");
  values[flag] = value;
}
const suite = values["--spoken"] ? spokenCases : assessmentCases;
if (values["--list"]) {
  for (const item of suite) console.log(`${item.id}\t${item.question}`);
} else {
  if (values["--live"] !== "true" || !values["--token-budget"])
    throw new Error(
      "Paid evaluation requires --live and an explicit --token-budget; use --list without credentials to inspect cases.",
    );
  const maxCalls = Number(values["--max-calls"] || 60),
    tokenBudget = Number(values["--token-budget"]);
  if (
    !Number.isInteger(maxCalls) ||
    maxCalls < 1 ||
    maxCalls > 60 ||
    !Number.isSafeInteger(tokenBudget) ||
    tokenBudget < 1 ||
    tokenBudget > 1000000
  )
    throw new Error("Use max-calls 1..60 and token-budget 1..1000000.");
  const selected = values["--ids"]?.split(","),
    cases = selected
      ? suite.filter((item) => selected.includes(item.id))
      : suite;
  if (!cases.length || (selected && cases.length !== new Set(selected).size))
    throw new Error("Unknown or duplicate case IDs");
  const output = resolve(
    values["--output"] ||
      `test-results/assessment-evaluation-${Date.now()}.json`,
  );
  if (existsSync(output))
    throw new Error(
      "The report already exists; select a new output path for an explicit new run.",
    );
  // Read private environment only after the operator explicitly chooses a paid run.
  if (existsSync("server/.env.local")) process.loadEnvFile("server/.env.local");
  if (!process.env.AI_API_KEY)
    throw new Error("Configure AI_API_KEY in the private environment first.");
  const baseUrl = process.env.AI_BASE_URL || "https://api.deepseek.com/v1",
    url = new URL(baseUrl);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(
      "The evaluation provider requires a plain HTTPS base URL without credentials or query parameters.",
    );
  const model = process.env.AI_MODEL || "deepseek-flash";
  const configurationId = createHash("sha256")
    .update(
      JSON.stringify({
        baseUrl,
        model,
        keyFingerprint: createHash("sha256")
          .update(process.env.AI_API_KEY)
          .digest("hex"),
      }),
    )
    .digest("hex");
  const complete = provider({
    baseUrl,
    model,
    apiKey: process.env.AI_API_KEY,
    tokenLimitField: tokenLimitField(baseUrl),
  });
  mkdirSync(dirname(output), { recursive: true });
  const signal = new AbortController();
  process.once("SIGINT", () => signal.abort());
  process.once("SIGTERM", () => signal.abort());
  const report = await evaluateAssessments({
    complete,
    model,
    configurationId,
    maxCalls,
    tokenBudget,
    cases,
    setVersion: values["--spoken"] ? "spoken-12-v2" : undefined,
    signal: signal.signal,
    checkpoint: (value) => {
      const temporary = output + ".tmp";
      writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
      renameSync(temporary, output);
    },
  });
  console.log(
    JSON.stringify({
      report: output,
      calls: report.calls,
      consumedTokens: report.consumedTokens,
      stoppedReason: report.stoppedReason,
      metrics: report.metrics,
      humanReviewRequired: true,
    }),
  );
  if (
    report.entries.some(
      (entry) => entry.status !== "completed" || !entry.checked?.passed,
    )
  )
    process.exitCode = 1;
}
