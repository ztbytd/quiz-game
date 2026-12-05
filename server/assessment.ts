import { z } from "zod";
import { assessmentSchema, type Assessment } from "../packages/contracts/ai.ts";
import { basePrompt, assessmentPrompt } from "./prompts.ts";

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
}
export function buildAssessmentMessages(input: AssessmentInput) {
  return [
    { role: "system", content: basePrompt + "\n" + assessmentPrompt },
    { role: "user", content: JSON.stringify(input) },
  ];
}

const checkSchema = z.object({
  task: z.string().trim().min(1),
  judgment: z.enum(["已完成", "错误断言", "未作答", "实质歧义", "待核实"]),
  quote: z.string(),
  reason: z.string().trim().min(1),
});
const reviewSchema = z.object({
  checks: z.array(checkSchema).min(1).max(5),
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
): Assessment {
  const { checks, answer, followup } = reviewSchema.parse(input);
  const result: Assessment = {
    covered: [],
    improvements: [],
    dimensions: [],
    answer,
    followup,
  };
  const tasks = new Set<string>();
  for (const { task, judgment, quote, reason } of checks) {
    if (tasks.has(task)) throw new Error("点评对同一要求给出了重复结论");
    tasks.add(task);
    if (
      judgment === "未作答"
        ? quote.trim() !== ""
        : !quote.trim() || !actualAnswer.includes(quote)
    ) {
      throw new Error("点评引用与实际回答不一致，请重新检查");
    }
    const outcome = outcomes[judgment];
    result.dimensions.push({ name: task, level: outcome.level, reason });
    if ("type" in outcome) {
      result.improvements.push({
        type: outcome.type,
        point: task,
        reason: quote ? "「" + quote + "」" + reason : reason,
      });
    } else {
      result.covered.push({ quote, comment: reason });
    }
  }
  return assessmentSchema.parse(result);
}
