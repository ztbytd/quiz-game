import { z } from "zod";
import { assessmentSchema, type Assessment } from "../packages/contracts/ai.ts";
import { basePrompt, assessmentPrompt } from "./prompts.ts";

type PreviousPoint = Pick<
  Assessment["improvements"][number],
  "point" | "reason"
>;
interface AssessmentInput {
  question?: string;
  reference: {
    answer?: string;
    rubric?: unknown;
    sources?: unknown;
    choices?: string[];
    correctAnswer?: number | boolean;
  };
  actualAnswer: string;
  request: string;
  previousPoints?: PreviousPoint[];
}
export function buildAssessmentMessages(input: AssessmentInput) {
  const revisionFormat = input.previousPoints
    ? "\n本次是改答。在上面的 JSON 对象顶层增加必填字段 previousCheckMap（整数数组）。按 previousPoints 的原顺序逐项填写对应 checks 的序号，首项编号 1。举例：本次 checks 依次认可原有背景、认可已改对的第一项、指出第二项仍漏答，两个旧项的映射就是 [2,3]。不要给数组成员加对象或标签。每个已补上的事实只能引用 actualAnswer 的逐字子串，引用与解释分别放在 quote 和 reason。"
    : "";
  return [
    {
      role: "system",
      content: basePrompt + "\n" + assessmentPrompt + revisionFormat,
    },
    { role: "user", content: JSON.stringify(input) },
  ];
}

const checkSchema = z.object({
  task: z.string().trim().min(1),
  judgment: z.enum(["已完成", "错误断言", "未作答", "实质歧义", "待核实"]),
  quote: z.string(),
  reason: z.string().trim().min(1),
  sameChangeAs: z.number().int().positive().nullish(),
  keep: z
    .object({
      quote: z.string().trim().min(1),
      comment: z.string().trim().min(1),
    })
    .nullish(),
});
const reviewSchema = z.object({
  checks: z.array(checkSchema).min(1).max(5),
  previousCheckMap: z.array(z.number().int().positive()).max(3).optional(),
  answer: assessmentSchema.shape.answer,
  followup: assessmentSchema.shape.followup,
});

const outcomes = {
  已完成: { level: "充分" },
  错误断言: { level: "有误", type: "错误" },
  未作答: { level: "缺失", type: "遗漏" },
  实质歧义: { level: "部分", type: "表达" },
  待核实: { level: "无法判断", type: "待核实" },
} as const;

// One judgment drives both the displayed dimension and its feedback.
export function presentAssessment(
  input: unknown,
  actualAnswer: string,
  previousPoints?: PreviousPoint[],
): Assessment {
  const { checks, answer, followup, previousCheckMap } =
    reviewSchema.parse(input);
  const result: Assessment = {
    covered: [],
    improvements: [],
    dimensions: [],
    answer,
    followup,
  };
  const tasks = new Set<string>();
  const canonical: number[] = [];
  for (const [
    index,
    { task, judgment, quote, reason, sameChangeAs, keep },
  ] of checks.entries()) {
    if (
      judgment === "未作答"
        ? quote.trim() !== ""
        : !quote.trim() || !actualAnswer.includes(quote)
    ) {
      throw new Error("点评引用与实际回答不一致，请重新检查");
    }
    const outcome = outcomes[judgment];
    if (keep) {
      if (
        judgment !== "错误断言" ||
        !actualAnswer.includes(keep.quote) ||
        keep.quote.includes(quote) ||
        quote.includes(keep.quote)
      )
        throw new Error("保留部分须引用作答中不同于错误原因的原文");
      if (!result.covered.some((item) => item.quote === keep.quote))
        result.covered.push(keep);
    }
    if (sameChangeAs != null) {
      const primary = checks[sameChangeAs - 1];
      if (
        sameChangeAs > index ||
        !primary ||
        primary.sameChangeAs != null ||
        judgment === "已完成" ||
        primary.judgment === "已完成"
      )
        throw new Error("点评引用了无效的改进项");
      canonical.push(sameChangeAs - 1);
      continue;
    }
    if (tasks.has(task)) throw new Error("点评对同一要求给出了重复结论");
    tasks.add(task);
    canonical.push(index);
    result.dimensions.push({ name: task, level: outcome.level, reason });
    if ("type" in outcome) {
      result.improvements.push({
        type: outcome.type,
        point: task,
        reason: quote ? "「" + quote + "」" + reason : reason,
      });
    } else if (!result.covered.some((item) => item.quote === quote)) {
      result.covered.push({ quote, comment: reason });
    }
  }
  if (previousPoints) {
    if ((previousCheckMap?.length ?? 0) !== previousPoints.length)
      throw new Error("改答对比未覆盖上次的每个改进项");
    result.progress = previousPoints.map(({ point }, i) => {
      const index = canonical[previousCheckMap![i]! - 1];
      const check = index === undefined ? undefined : checks[index];
      if (!check) throw new Error("改答对比引用了不存在的判断");
      return {
        point,
        currentPoint: check.task,
        resolved: check.judgment === "已完成",
        evidence: check.quote,
        reason: check.reason,
      };
    });
  }
  return assessmentSchema.parse(result);
}

export function previousAssessmentPoints(assessment: unknown) {
  return assessmentSchema
    .parse(assessment)
    .improvements.filter((item) => item.type !== "拓展")
    .map(({ point, reason }) => ({ point, reason }));
}
