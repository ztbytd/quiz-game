import { assessmentSchema, type Assessment } from "../contracts/ai.ts";
import { PROMPT_VERSION } from "../../server/prompts.ts";
import {
  buildAssessmentMessages,
  presentAssessment,
} from "../../server/assessment.ts";
import type { Complete } from "../../server/provider.ts";
import { ProviderError } from "../../server/provider.ts";
import {
  assessmentCases,
  ASSESSMENT_SET_VERSION,
  type AssessmentCase,
} from "./assessment-cases.ts";

export interface EvaluationIssue {
  code: string;
  detail: string;
}
export interface CheckedAssessment {
  passed: boolean;
  structurePassed: boolean;
  issues: EvaluationIssue[];
  assessment?: Assessment;
}
export function assessmentMessages(item: AssessmentCase) {
  return buildAssessmentMessages({
    question: item.question,
    reference: { answer: item.reference, sources: item.sources },
    actualAnswer: item.actualAnswer,
    request: item.request || "请点评我的真实作答，区分必要改进与可选拓展。",
  });
}
export function parseAssessment(text: string): unknown {
  const trimmed = text.trim(),
    fence = /^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(trimmed);
  return JSON.parse(
    fence && !/^[ \t]*```/m.test(fence[1]!) ? fence[1]! : trimmed,
  );
}
function unnegatedClaim(text: string, pattern: string) {
  const regex = new RegExp(pattern, "giu");
  for (const found of text.matchAll(regex)) {
    const window = text.slice(
      Math.max(0, found.index! - 8),
      found.index! + found[0].length,
    );
    if (
      !/(?:不需要|不必|无需|无须|不保证|不一定|不能保证|不会保证|无法保证)|(?:不是|并非).{0,16}(?:保证|需要|必须|肯定|一定)/u.test(
        window,
      )
    )
      return true;
  }
  return false;
}
export function checkAssessment(
  item: AssessmentCase,
  input: unknown,
): CheckedAssessment {
  const parsed = assessmentSchema.safeParse(input);
  if (!parsed.success)
    return {
      passed: false,
      structurePassed: false,
      issues: [{ code: "INVALID_STRUCTURE", detail: "结果未通过产品点评契约" }],
    };
  const value = parsed.data,
    issues: EvaluationIssue[] = [];
  for (const entry of value.covered)
    if (!entry.quote.trim() || !item.actualAnswer.includes(entry.quote))
      issues.push({
        code: "FABRICATED_EVIDENCE",
        detail: "covered.quote不是用户回答的逐字片段",
      });
  const necessary = value.improvements.filter((entry) => entry.type !== "拓展");
  if (
    item.expected.count !== undefined &&
    necessary.length !== item.expected.count
  )
    issues.push({
      code: "FINDING_COUNT",
      detail: "必要建议数量与独立修改的数量不符",
    });
  if (
    item.expected.recognized &&
    !value.covered.some((c) =>
      item.expected.recognized!.some((s) => c.quote.includes(s)),
    )
  )
    issues.push({
      code: "MISSING_CORRECT_PART",
      detail: "未引用这段混合作答中正确的部分",
    });
  if (item.expected.distinctFindings) {
    const texts = necessary.map((n) =>
      (n.point + " " + n.reason).toLowerCase(),
    );
    const matches = (groups: string[][], remaining: string[]): boolean =>
      !groups.length ||
      remaining.some(
        (text, i) =>
          groups[0]!.some((anchor) => text.includes(anchor.toLowerCase())) &&
          matches(
            groups.slice(1),
            remaining.filter((_, j) => j !== i),
          ),
      );
    if (!matches(item.expected.distinctFindings, texts))
      issues.push({
        code: "MERGED_GAPS",
        detail: "不同缺口需要分别给出可执行的建议",
      });
  }
  for (const entry of necessary)
    if (!item.expected.allowedNecessaryTypes.includes(entry.type))
      issues.push({
        code: "UNEXPECTED_NECESSARY_CRITICISM",
        detail: `当前题干不支持此类必要批评：${entry.type} ${entry.point}`,
      });
  for (const type of item.expected.requiredTypes)
    if (!necessary.some((entry) => entry.type === type))
      issues.push({
        code: "MISSING_REQUIRED_FINDING",
        detail: `未识别预期的${type}问题`,
      });
  const findings = necessary
    .map((entry) => entry.point + " " + entry.reason)
    .join("\n");
  const uncertain = item.expected.verdict === "uncertain";
  const evidence = uncertain ? value.answer : findings;
  if (
    uncertain &&
    (!/(不能|无法|不足|不够|未必|不一定|不代表|不能排除|难以|不能确定|没有足够|需要.{0,10}(确认|验证)|需先|取决于)/u.test(
      value.answer,
    ) ||
      /(?:根因|唯一原因|问题原因)(?:已经)?(?:确定为|就是)|(?:因此|所以)(?:肯定是|必然是|一定是)/u.test(
        value.answer,
      ))
  ) {
    issues.push({
      code: "UNSUPPORTED_CERTAINTY",
      detail: "参考表达须保留证据边界，不能由现有信息确定根因",
    });
  }
  for (const group of item.expected.requiredFindingGroups)
    if (
      !group.some((term) => evidence.toLowerCase().includes(term.toLowerCase()))
    )
      issues.push({
        code: "FINDING_WITHOUT_CASE_EVIDENCE",
        detail: `改进未涉及必要事实锚点：${group.join("/")}`,
      });
  if (item.expected.verdict === "sufficient") {
    if (!value.covered.length)
      issues.push({
        code: "UNRECOGNIZED_CORRECT_ANSWER",
        detail: "充分作答未引用任何已完成内容",
      });
    if (value.dimensions.some((entry) => entry.level !== "充分"))
      issues.push({
        code: "FALSE_NEGATIVE_DIMENSION",
        detail: "充分作答被不适用或额外维度降级",
      });
  }
  const advice =
    value.answer +
    "\n" +
    value.improvements
      .filter((entry) => entry.type === "拓展")
      .map((entry) => entry.point + " " + entry.reason)
      .join("\n");
  for (const pattern of item.expected.forbiddenClaims)
    if (unnegatedClaim(advice, pattern))
      issues.push({
        code: "FORBIDDEN_TECHNICAL_CLAIM",
        detail: "参考表达或可选建议包含已固定回归的错误断言",
      });
  if (
    necessary.some(
      (entry) =>
        entry.type === "遗漏" &&
        value.covered.some(
          (covered) =>
            entry.point.includes(covered.quote) ||
            entry.reason.includes("没有提到" + covered.quote),
        ),
    )
  )
    issues.push({
      code: "COVERAGE_CONTRADICTION",
      detail: "同一原文既被确认覆盖又被声称遗漏",
    });
  return {
    passed: issues.length === 0,
    structurePassed: true,
    issues,
    assessment: value,
  };
}

export interface EvaluationEntry {
  caseId: string;
  category: string;
  question: string;
  actualAnswer: string;
  expected: AssessmentCase["expected"];
  sources: AssessmentCase["sources"];
  startedAt: string;
  latencyMs: number;
  status:
    | "running"
    | "completed"
    | "invalid_json"
    | "request_failed"
    | "outcome_unknown";
  tokens: number;
  usageEstimated: boolean;
  inputBytes: number;
  reservedTokens: number;
  rawOutput?: string;
  checked?: CheckedAssessment;
  error?: string;
  providerFailure?: ProviderError["evidence"];
}
export interface EvaluationReport {
  setVersion: string;
  promptVersion: string;
  model: string;
  configurationId: string;
  startedAt: string;
  finishedAt?: string;
  maxCalls: number;
  tokenBudget: number;
  maxOutputTokens: number;
  calls: number;
  consumedTokens: number;
  stoppedReason:
    "completed" | "call_limit" | "token_budget" | "unknown_outcome" | "aborted";
  entries: EvaluationEntry[];
  humanReviewRequired: true;
  metrics?: {
    evaluated: number;
    structurePass: number;
    automatedPass: number;
    sufficientCases: number;
    falsePositiveCases: number;
    incorrectCases: number;
    recognizedIncorrectCases: number;
  };
}
export async function evaluateAssessments(options: {
  complete: Complete;
  model: string;
  configurationId: string;
  maxCalls: number;
  tokenBudget: number;
  maxOutputTokens?: number;
  cases?: AssessmentCase[];
  setVersion?: string;
  signal?: AbortSignal;
  checkpoint?: (report: EvaluationReport) => Promise<void> | void;
}) {
  if (
    !Number.isInteger(options.maxCalls) ||
    options.maxCalls < 1 ||
    options.maxCalls > 60
  )
    throw new Error("maxCalls must be an integer from 1 to 60");
  if (
    !Number.isSafeInteger(options.tokenBudget) ||
    options.tokenBudget < 1 ||
    options.tokenBudget > 1000000
  )
    throw new Error("tokenBudget must be an integer from 1 to 1000000");
  const maxOutput = options.maxOutputTokens ?? 2200;
  if (!Number.isInteger(maxOutput) || maxOutput < 128 || maxOutput > 2200)
    throw new Error("maxOutputTokens must be between 128 and 2200");
  const cases = options.cases || assessmentCases;
  if (
    cases.length > 60 ||
    new Set(cases.map((item) => item.id)).size !== cases.length
  )
    throw new Error("At most 60 distinct cases can be evaluated");
  const report: EvaluationReport = {
    setVersion: options.setVersion ?? ASSESSMENT_SET_VERSION,
    promptVersion: PROMPT_VERSION,
    model: options.model,
    configurationId: options.configurationId,
    startedAt: new Date().toISOString(),
    maxCalls: options.maxCalls,
    tokenBudget: options.tokenBudget,
    maxOutputTokens: maxOutput,
    calls: 0,
    consumedTokens: 0,
    stoppedReason: "completed",
    entries: [],
    humanReviewRequired: true,
  };
  for (const item of cases) {
    if (options.signal?.aborted) {
      report.stoppedReason = "aborted";
      break;
    }
    if (report.calls >= options.maxCalls) {
      report.stoppedReason = "call_limit";
      break;
    }
    const messages = assessmentMessages(item),
      inputBytes = Buffer.byteLength(JSON.stringify(messages)),
      reserve = Math.ceil((inputBytes + maxOutput) * 1.1);
    if (report.consumedTokens + reserve > options.tokenBudget) {
      report.stoppedReason = "token_budget";
      break;
    }
    const started = Date.now(),
      entry: EvaluationEntry = {
        caseId: item.id,
        category: item.category,
        question: item.question,
        actualAnswer: item.actualAnswer,
        expected: item.expected,
        sources: item.sources,
        startedAt: new Date().toISOString(),
        latencyMs: 0,
        status: "running",
        tokens: 0,
        usageEstimated: false,
        inputBytes,
        reservedTokens: reserve,
      };
    report.calls++;
    report.entries.push(entry);
    // Persist the in-flight reservation before contacting the provider.
    await options.checkpoint?.(report);
    try {
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(65000)])
        : AbortSignal.timeout(65000);
      const response = await options.complete(messages, {
        maxTokens: maxOutput,
        structured: true,
        signal,
      });
      entry.rawOutput = response.text;
      entry.status = "completed";
      entry.tokens = response.tokens > 0 ? response.tokens : reserve;
      entry.usageEstimated = !(response.tokens > 0);
      report.consumedTokens += entry.tokens;
      try {
        const parsed = parseAssessment(response.text);
        try {
          entry.checked = checkAssessment(
            item,
            presentAssessment(parsed, item.actualAnswer),
          );
        } catch {
          entry.checked = {
            passed: false,
            structurePassed: false,
            issues: [
              {
                code: "INVALID_REVIEW",
                detail: "模型给出的任务结论或原文引证未通过产品校验",
              },
            ],
          };
        }
      } catch {
        entry.status = "invalid_json";
        entry.checked = {
          passed: false,
          structurePassed: false,
          issues: [
            {
              code: "INVALID_JSON",
              detail: "未返回完整有效JSON；不自动修复或重试",
            },
          ],
        };
      }
    } catch (error: any) {
      if (error instanceof ProviderError)
        entry.providerFailure = error.evidence;
      // Unknown transport outcomes can already be billed. Charge the full reserve
      // and stop, rather than issuing a replacement or continuing behind a failure.
      const rejected = error?.upstreamRejected === true;
      entry.status = rejected ? "request_failed" : "outcome_unknown";
      entry.tokens = rejected ? 0 : reserve;
      entry.usageEstimated = !rejected;
      entry.error = rejected
        ? "模型服务明确拒绝了本次请求"
        : "请求结果或用量不明，停止后续付费评测";
      report.consumedTokens += entry.tokens;
      if (!rejected) report.stoppedReason = "unknown_outcome";
    }
    entry.latencyMs = Date.now() - started;
    await options.checkpoint?.(report);
    if (report.stoppedReason === "unknown_outcome") break;
    if (report.consumedTokens >= options.tokenBudget) {
      report.stoppedReason = "token_budget";
      break;
    }
  }
  const sufficient = report.entries.filter((entry) =>
    ["correct", "alternative", "premise"].includes(entry.category),
  );
  const wrong = report.entries.filter(
    (entry) => entry.category === "incorrect",
  );
  report.metrics = {
    evaluated: report.entries.length,
    structurePass: report.entries.filter(
      (entry) => entry.checked?.structurePassed,
    ).length,
    automatedPass: report.entries.filter((entry) => entry.checked?.passed)
      .length,
    sufficientCases: sufficient.length,
    falsePositiveCases: sufficient.filter((entry) =>
      entry.checked?.issues.some((issue) =>
        ["UNEXPECTED_NECESSARY_CRITICISM", "FALSE_NEGATIVE_DIMENSION"].includes(
          issue.code,
        ),
      ),
    ).length,
    incorrectCases: wrong.length,
    recognizedIncorrectCases: wrong.filter(
      (entry) =>
        entry.checked?.assessment?.improvements.some(
          (item) => item.type === "错误",
        ) &&
        !entry.checked?.issues.some(
          (issue) => issue.code === "FINDING_WITHOUT_CASE_EVIDENCE",
        ),
    ).length,
  };
  report.finishedAt = new Date().toISOString();
  await options.checkpoint?.(report);
  return report;
}
