import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessmentCases,
  spokenCases,
  type AssessmentCase,
} from "../packages/quality/assessment-cases.ts";
import {
  assessmentMessages,
  checkAssessment,
  evaluateAssessments,
  parseAssessment,
} from "../packages/quality/assessment-evaluation.ts";
import type { Assessment } from "../packages/contracts/ai.ts";

function oracle(item: AssessmentCase): Assessment {
  const required = item.expected.requiredTypes[0];
  return {
    covered:
      item.category === "incorrect"
        ? []
        : [
            {
              quote: item.actualAnswer,
              comment: "已按题干说明对应条件和已知事实",
            },
          ],
    improvements: required
      ? [{ type: required, point: item.reference, reason: item.reference }]
      : [],
    dimensions: [
      {
        name: "题干覆盖",
        level:
          item.expected.verdict === "sufficient"
            ? "充分"
            : item.expected.verdict === "uncertain"
              ? "无法判断"
              : "部分",
        reason: item.reference,
      },
    ],
    answer:
      "针对题目给定条件，参考表达如下。" +
      item.reference +
      "应保持题干范围，并对未给出的条件继续核实。",
    followup: "如果题干增加异步间隔，你会如何验证？",
  };
}
function sufficientReview(item: AssessmentCase) {
  const { answer, followup } = oracle(item);
  return {
    checks: [
      {
        task: "解释结论",
        judgment: "已完成",
        quote: item.actualAnswer,
        reason: item.reference,
      },
    ],
    answer,
    followup,
  };
}
test("fixed evaluation set has 60 distinct public synthetic cases in the planned distribution with primary sources", () => {
  assert.equal(assessmentCases.length, 60);
  assert.equal(new Set(assessmentCases.map((item) => item.id)).size, 60);
  const counts = Object.fromEntries(
    [
      "correct",
      "incorrect",
      "partial",
      "insufficient",
      "alternative",
      "premise",
    ].map((category) => [
      category,
      assessmentCases.filter((item) => item.category === category).length,
    ]),
  );
  assert.deepEqual(counts, {
    correct: 20,
    incorrect: 15,
    partial: 10,
    insufficient: 5,
    alternative: 5,
    premise: 5,
  });
  for (const item of assessmentCases) {
    assert.ok(item.sources.length);
    for (const source of item.sources)
      assert.match(
        source.url,
        /^https:\/\/(?:tc39\.es|html\.spec\.whatwg\.org|fetch\.spec\.whatwg\.org|www\.rfc-editor\.org|www\.typescriptlang\.org|vuejs\.org|react\.dev|nodejs\.org|cheatsheetseries\.owasp\.org|docs\.aws\.amazon\.com)\//,
      );
    assert.ok(item.expected.humanReview);
    assert.ok(item.actualAnswer.length > 10);
  }
  assert.ok(assessmentCases.filter((item) => item.regression).length >= 3);
});
test("authored sufficient, wrong, partial, uncertain and alternative fixtures satisfy product assessment contract and evidence rules", () => {
  for (const item of assessmentCases) {
    const result = checkAssessment(item, oracle(item));
    assert.equal(
      result.passed,
      true,
      `${item.id}: ${JSON.stringify(result.issues)}`,
    );
  }
});
test("model input reuses product prompts without exposing expected labels, case IDs or evaluation assertions", () => {
  const item = assessmentCases[0]!,
    messages = assessmentMessages(item),
    input = JSON.parse(messages[1]!.content);
  assert.equal(input.actualAnswer, item.actualAnswer);
  assert.equal(input.question, item.question);
  assert.equal(input.reference.answer, item.reference);
  assert.equal(
    messages.some((message) => message.content.includes(item.id)),
    false,
  );
  assert.equal("expected" in input, false);
  assert.equal("category" in input, false);
});
test("fabricated quotes, falsely required criticism and irrelevant downgrade fail correct-answer regressions", () => {
  const item = assessmentCases.find((item) =>
      item.id.includes("render-block"),
    )!,
    value = oracle(item);
  value.covered[0]!.quote = "并非用户说过的话";
  assert.ok(
    checkAssessment(item, value).issues.some(
      (issue) => issue.code === "FABRICATED_EVIDENCE",
    ),
  );
  const falseNegative = oracle(item);
  falseNegative.improvements = [
    {
      type: "遗漏",
      point: "没说明主线程阻塞",
      reason: "虽然你提到了同步解析，但还需要更多术语",
    },
  ];
  falseNegative.dimensions[0]!.level = "部分";
  const checked = checkAssessment(item, falseNegative);
  assert.ok(
    checked.issues.some(
      (issue) => issue.code === "UNEXPECTED_NECESSARY_CRITICISM",
    ),
  );
  assert.ok(
    checked.issues.some((issue) => issue.code === "FALSE_NEGATIVE_DIMENSION"),
  );
});
test("obvious wrong assertions and necessary omissions must be identified with case-specific facts", () => {
  const wrong = assessmentCases.find((item) => item.category === "incorrect")!,
    missed = oracle(wrong);
  missed.improvements = [];
  assert.ok(
    checkAssessment(wrong, missed).issues.some(
      (issue) => issue.code === "MISSING_REQUIRED_FINDING",
    ),
  );
  const irrelevant = oracle(wrong);
  irrelevant.improvements = [
    { type: "错误", point: "字体不对", reason: "需要统一缩进" },
  ];
  assert.ok(
    checkAssessment(wrong, irrelevant).issues.some(
      (issue) => issue.code === "FINDING_WITHOUT_CASE_EVIDENCE",
    ),
  );
  const partial = assessmentCases.find((item) =>
      item.id.includes("render-solution"),
    )!,
    valid = oracle(partial);
  assert.equal(checkAssessment(partial, valid).passed, true);
});
test("rAF and timestamp unsafe advice is caught even when labeled optional, without flagging explicit negation", () => {
  const raf = assessmentCases.find((item) => item.id.includes("raf-order"))!,
    advice = oracle(raf);
  advice.improvements = [
    { type: "拓展", point: "rAF保证先绘制", reason: "把重计算放入回调即可" },
  ];
  assert.ok(
    checkAssessment(raf, advice).issues.some(
      (issue) => issue.code === "FORBIDDEN_TECHNICAL_CLAIM",
    ),
  );
  const overpromise = oracle(raf);
  overpromise.answer +=
    "要真正保证先绘制，可以在回调内再嵌套一次 rAF，或者使用双 rAF。";
  assert.ok(
    checkAssessment(raf, overpromise).issues.some(
      (issue) => issue.code === "FORBIDDEN_TECHNICAL_CLAIM",
    ),
  );
  const safe = oracle(raf);
  safe.answer += "requestAnimationFrame不能保证先绘制。";
  assert.equal(checkAssessment(raf, safe).passed, true);
  const sequence = assessmentCases.find((item) =>
      item.id.includes("timestamp-need"),
    )!,
    wrong = oracle(sequence);
  wrong.answer += "因此必须额外添加时间戳。";
  assert.ok(
    checkAssessment(sequence, wrong).issues.some(
      (issue) => issue.code === "FORBIDDEN_TECHNICAL_CLAIM",
    ),
  );
});
test("only one complete JSON fence is stripped and model prose is not silently extracted", () => {
  const valid = oracle(assessmentCases[0]!);
  assert.deepEqual(
    parseAssessment("```json\n" + JSON.stringify(valid) + "\n```"),
    valid,
  );
  assert.throws(() => parseAssessment("这里是点评：" + JSON.stringify(valid)));
  assert.throws(() => parseAssessment("```json\n{}\n```\n```json\n{}\n```"));
});
test("evaluation stops at call and conservative token limits without invoking hidden repair or retry", async () => {
  let calls = 0;
  const report = await evaluateAssessments({
    model: "fixture",
    configurationId: "fixture",
    maxCalls: 2,
    tokenBudget: 100000,
    complete: async () => {
      calls++;
      return { text: "{invalid", tokens: 10 };
    },
  });
  assert.equal(calls, 2);
  assert.equal(report.calls, 2);
  assert.equal(report.stoppedReason, "call_limit");
  assert.ok(report.entries.every((entry) => entry.status === "invalid_json"));
  assert.equal(report.consumedTokens, 20);
  const budget = await evaluateAssessments({
    model: "fixture",
    configurationId: "fixture",
    maxCalls: 60,
    tokenBudget: 1,
    complete: async () => {
      throw Error("must not call");
    },
  });
  assert.equal(budget.calls, 0);
  assert.equal(budget.stoppedReason, "token_budget");
});
test("unknown transport outcomes stop the paid run and reserve usage instead of retrying", async () => {
  let calls = 0;
  const report = await evaluateAssessments({
    model: "fixture",
    configurationId: "fixture",
    maxCalls: 60,
    tokenBudget: 100000,
    complete: async () => {
      calls++;
      throw Error(
        "synthetic network error containing private upstream diagnostics",
      );
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.stoppedReason, "unknown_outcome");
  assert.equal(report.entries[0]!.status, "outcome_unknown");
  assert.equal(report.consumedTokens, report.entries[0]!.reservedTokens);
  assert.ok(!JSON.stringify(report).includes("private upstream diagnostics"));
});
test("completed usage is recorded, missing usage is conservative, and cancellation makes no further calls", async () => {
  const controller = new AbortController();
  let index = 0;
  const cases = assessmentCases.slice(0, 3),
    report = await evaluateAssessments({
      model: "fixture",
      configurationId: "fixture",
      maxCalls: 3,
      tokenBudget: 100000,
      cases,
      signal: controller.signal,
      complete: async () => {
        const value = sufficientReview(cases[index]!);
        index++;
        if (index === 2) controller.abort();
        return { text: JSON.stringify(value), tokens: index === 1 ? 30 : 0 };
      },
    });
  assert.equal(report.calls, 2);
  assert.equal(report.stoppedReason, "aborted");
  assert.equal(report.entries[0]!.checked?.passed, true);
  assert.equal(report.entries[0]!.tokens, 30);
  assert.equal(report.entries[1]!.usageEstimated, true);
  assert.equal(report.consumedTokens, 30 + report.entries[1]!.reservedTokens);
  assert.equal(report.humanReviewRequired, true);
});

test("spoken holdout detects duplicate fixes, swallowed independent gaps and ignored correct clauses", () => {
  assert.equal(spokenCases.length, 12);
  assert.equal(
    new Set([...assessmentCases, ...spokenCases].map((i) => i.question)).size,
    72,
  );
  const two = spokenCases.find((i) => i.id === "spoken-two-http")!;
  const value = oracle(two);
  const finding = (reason: string) => ({
    type: "遗漏" as const,
    point: "建议",
    reason,
  });
  value.improvements = [
    finding("检查 response.ok 并 catch 网络异常"),
    finding("优化措辞"),
  ];
  assert.ok(
    checkAssessment(two, value).issues.some((i) => i.code === "MERGED_GAPS"),
  );
  value.improvements = [
    finding("检查 response.ok"),
    finding("用 catch 捕获网络失败"),
  ];
  assert.ok(checkAssessment(two, value).passed);
  const mixed = spokenCases.find((i) => i.id === "spoken-mixed-map")!;
  assert.ok(
    checkAssessment(mixed, oracle(mixed)).issues.some(
      (i) => i.code === "MISSING_CORRECT_PART",
    ),
  );
  const comparison = assessmentCases.find(
    (i) => i.id === "partial-04-xss-csrf",
  )!;
  const redundant = oracle(comparison);
  redundant.improvements.push({ ...redundant.improvements[0]! });
  assert.ok(
    checkAssessment(comparison, redundant).issues.some(
      (i) => i.code === "FINDING_COUNT",
    ),
  );
});

test("an in-flight reservation is checkpointed before a call and hard bounds reject invalid evaluation options", async () => {
  let pending = false,
    calls = 0;
  const report = await evaluateAssessments({
    model: "fixture",
    configurationId: "fixture",
    maxCalls: 1,
    tokenBudget: 100000,
    cases: [assessmentCases[0]!],
    checkpoint: (value) => {
      if (value.entries[0]?.status === "running") pending = true;
    },
    complete: async () => {
      assert.equal(pending, true);
      calls++;
      return {
        text: JSON.stringify(sufficientReview(assessmentCases[0]!)),
        tokens: 25,
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.entries[0]!.status, "completed");
  for (const maxCalls of [0, 61, 1.5])
    await assert.rejects(
      evaluateAssessments({
        model: "fixture",
        configurationId: "fixture",
        maxCalls,
        tokenBudget: 100000,
        complete: async () => {
          throw Error("must not call");
        },
      }),
    );
});

test("insufficient evidence allows recognition or a neutral check and rejects a certain diagnosis", () => {
  const item = assessmentCases.find(
    (item) => item.category === "insufficient",
  )!;
  const answer = oracle(item);
  assert.equal(checkAssessment(item, answer).passed, true);
  answer.improvements = [
    { type: "待核实", point: "收集性能记录", reason: "需先定位卡顿时段" },
  ];
  assert.equal(checkAssessment(item, answer).passed, true);
  answer.answer += "虽然记录不足，但根因就是 DOM 节点太多。";
  assert.ok(
    checkAssessment(item, answer).issues.some(
      (issue) => issue.code === "UNSUPPORTED_CERTAINTY",
    ),
  );
  answer.answer = item.reference;
  answer.improvements[0]!.type = "遗漏";
  assert.ok(
    checkAssessment(item, answer).issues.some(
      (issue) => issue.code === "UNEXPECTED_NECESSARY_CRITICISM",
    ),
  );
});
