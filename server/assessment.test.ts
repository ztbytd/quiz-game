import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAssessmentMessages, presentAssessment } from "./assessment.ts";

const example = {
  answer:
    "我会先确认每个阶段的耗时，再决定如何处理失败响应，并记录下一次复测的条件。",
  followup: "你准备如何确认故障发生的位置？",
};
const actual = "只有总耗时，没有分段数据。返回 502 会自动 reject。";
test("the same judgments drive recognized evidence, a correction and a distinct missing requirement", () => {
  const result = presentAssessment(
    {
      ...example,
      checks: [
        {
          task: "判断瓶颈",
          judgment: "已完成",
          quote: "只有总耗时，没有分段数据。",
          reason: "明确了当前观测的限制。",
        },
        {
          task: "处理响应",
          judgment: "错误断言",
          quote: "返回 502 会自动 reject。",
          reason: "应检查 Response.ok 并在业务层处理失败。",
        },
        {
          task: "复测",
          judgment: "未作答",
          quote: "",
          reason: "题干另问如何验证改动，需给出观测指标。",
        },
      ],
    },
    actual,
  );
  assert.deepEqual(
    result.improvements.map((x) => x.type),
    ["错误", "遗漏"],
  );
  assert.match(result.improvements[0]!.reason, /返回 502 会自动 reject/);
  assert.deepEqual(
    result.dimensions.map((x) => x.level),
    ["充分", "有误", "缺失"],
  );
  assert.equal(result.covered.length, 1);
});
test("a judgment about a claim must cite this answer and an omission cannot attribute invented text", () => {
  for (const judgment of [
    "错误断言",
    "实质歧义",
    "待核实",
    "已完成",
    "未作答",
  ]) {
    assert.throws(
      () =>
        presentAssessment(
          {
            ...example,
            checks: [
              { task: "判断", judgment, quote: "别的题的原话", reason: "说明" },
            ],
          },
          actual,
        ),
      /引用/,
    );
  }
  const check = {
    task: "观测条件",
    judgment: "已完成",
    quote: "只有总耗时，没有分段数据。",
    reason: "已说明观测条件",
  };
  assert.throws(
    () =>
      presentAssessment(
        {
          ...example,
          checks: [check, { ...check, judgment: "未作答", quote: "" }],
        },
        actual,
      ),
    /重复结论/,
  );
});
test("choice context and the latest verbatim answer are sent as task data", () => {
  const input = {
    question: "哪个会抛错？",
    reference: { choices: ["A", "B"], correctAnswer: 1 },
    actualAnswer: "B",
    request: "点评作答",
  };
  assert.deepEqual(
    JSON.parse(buildAssessmentMessages(input)[1]!.content),
    input,
  );
});
test("recognizes the actual correct conclusion while correcting the quoted cause", () => {
  const check = {
    task: "因果",
    judgment: "错误断言",
    quote: "因为变量变成空的",
    reason: "问题出在索引",
    keep: { quote: "会丢掉末项", comment: "边界结果正确" },
  };
  const answer = "会丢掉末项，因为变量变成空的。";
  const result = presentAssessment({ ...example, checks: [check] }, answer);
  assert.deepEqual(result.covered, [check.keep]);
  assert.equal(result.improvements.length, 1);
  for (const quote of ["没有说过", check.quote])
    assert.throws(() =>
      presentAssessment(
        { ...example, checks: [{ ...check, keep: { ...check.keep, quote } }] },
        answer,
      ),
    );
});

test("one correction can cover two judgments, while two independent gaps remain distinct", () => {
  const missing = { judgment: "未作答", quote: "", reason: "补上对应操作" };
  const checks = [
    { ...missing, task: "解释筛选" },
    { ...missing, task: "与映射对比", sameChangeAs: 1 },
    { ...missing, task: "解释累积" },
  ];
  const prior = [
    { point: "数组筛选", reason: "需要说明条件" },
    { point: "累积器", reason: "遗漏归约" },
  ];
  const review = presentAssessment(
    { ...example, checks, previousCheckMap: [2, 3] },
    actual,
    prior,
  );
  assert.deepEqual(
    review.improvements.map((x) => x.point),
    ["解释筛选", "解释累积"],
  );
  assert.deepEqual(
    review.progress?.map((x) => [x.currentPoint, x.resolved]),
    [
      ["解释筛选", false],
      ["解释累积", false],
    ],
  );
  for (const previousCheckMap of [[1], [0, 1], [1, 4]])
    assert.throws(() =>
      presentAssessment(
        { ...example, checks, previousCheckMap },
        actual,
        prior,
      ),
    );
  assert.throws(() =>
    presentAssessment(
      { ...example, checks: [{ ...checks[0], sameChangeAs: 1 }] },
      actual,
    ),
  );
});
