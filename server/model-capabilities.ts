import { z } from "zod";
import type { Database, Sql } from "./db.ts";
import type { Complete, StreamEvidence } from "./provider.ts";
import { questionSchema } from "../packages/contracts/ai.ts";
import {
  capabilityKinds,
  type CapabilityKind,
  type CapabilityResult,
  type ModelCapabilities,
} from "../packages/contracts/model-capabilities.ts";

const kindSchema = z.enum(capabilityKinds);
const inputSchema = z
  .object({
    key: z.string().min(8).max(160),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    acknowledgeUnknown: z.boolean().optional(),
  })
  .strict();
export class ModelCapabilityError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "ModelCapabilityError";
    this.statusCode = statusCode;
    this.code = code;
  }
}
const error = (statusCode: number, code: string, message: string) =>
  new ModelCapabilityError(statusCode, code, message);
export function createModelCapabilities(options: {
  db: Database;
  describe: (
    owner: string,
  ) => Promise<{
    fingerprint: string;
    configured: boolean;
    model: string;
    baseUrl: string;
  }>;
}) {
  const { db } = options;
  function result(run: any, kind: CapabilityKind): CapabilityResult {
    if (run?.output?.capability) return run.output.capability;
    return {
      kind,
      status:
        !run ||
        ["queued", "running", "outcome_unknown", "canceled"].includes(
          run.status,
        )
          ? "unverified"
          : "failed",
      checkedAt: run?.updated_at || "",
      detail: run
        ? run.error ||
          (run.status === "running" || run.status === "queued"
            ? "正在验证"
            : "验证未完成")
        : "尚未主动验证",
    };
  }
  async function status(owner: string): Promise<ModelCapabilities> {
    const selected = await options.describe(owner);
    const checks = await Promise.all(
      capabilityKinds.map(async (kind) => {
        const run =
          (
            await db.query(
              "SELECT * FROM runs WHERE owner=$1 AND kind='capability' AND input->>'fingerprint'=$2 AND input->>'capability'=$3 ORDER BY created_at DESC,id DESC LIMIT 1",
              [owner, selected.fingerprint, kind],
            )
          ).rows[0] || null;
        return { kind, result: result(run, kind), run };
      }),
    );
    return { ...selected, checks };
  }
  async function prepare(owner: string, kindInput: unknown, input: unknown) {
    const kind = kindSchema.parse(kindInput),
      value = inputSchema.parse(input);
    const selected = await options.describe(owner);
    if (!selected.configured)
      throw error(503, "AI_NOT_CONFIGURED", "请先保存可用的模型配置");
    if (selected.fingerprint !== value.fingerprint)
      throw error(409, "PROVIDER_CHANGED", "模型配置已变化，请刷新后验证");
    const old = (
      await db.query("SELECT * FROM runs WHERE owner=$1 AND key=$2", [
        owner,
        value.key,
      ])
    ).rows[0];
    if (
      old &&
      (old.kind !== "capability" ||
        old.input.fingerprint !== value.fingerprint ||
        old.input.capability !== kind)
    )
      throw error(
        409,
        "CAPABILITY_REQUEST_CONFLICT",
        "同一请求标识不能用于其他能力验证",
      );
    return {
      old,
      value,
      input: {
        capability: kind,
        fingerprint: selected.fingerprint,
        model: selected.model,
        baseUrl: selected.baseUrl,
        reserve: kind === "structured" ? 12000 : 4000,
        acknowledgeUnknown: !!value.acknowledgeUnknown,
        capabilityPromptVersion: "MODEL_CAPABILITY_V1",
      },
    };
  }
  async function reserve(tx: Sql, owner: string, input: any) {
    const active = (
      await tx.query(
        "SELECT status FROM runs WHERE owner=$1 AND kind='capability' AND input->>'fingerprint'=$2 AND input->>'capability'=$3 AND status IN ('queued','running','outcome_unknown') ORDER BY created_at DESC",
        [owner, input.fingerprint, input.capability],
      )
    ).rows;
    if (active.some((run: any) => ["queued", "running"].includes(run.status)))
      throw error(409, "CAPABILITY_ACTIVE", "当前能力正在验证，请等待或取消");
    if (
      active.some((run: any) => run.status === "outcome_unknown") &&
      !input.acknowledgeUnknown
    )
      throw error(
        409,
        "CAPABILITY_UNKNOWN",
        "上次验证结果和用量待核实，请确认后再主动发起新的验证",
      );
  }
  async function execute(
    run: any,
    selected: { fingerprint: string },
    call: Complete,
    signal: AbortSignal,
  ): Promise<CapabilityResult> {
    if (selected.fingerprint !== run.input.fingerprint)
      throw error(
        409,
        "PROVIDER_CHANGED",
        "模型配置已变化，本次未调用模型，请重新验证",
      );
    const kind = kindSchema.parse(run.input.capability),
      started = Date.now();
    let evidence: StreamEvidence | undefined;
    const prompt =
      kind === "structured"
        ? '生成一道关于JavaScript事件循环的口述练习题，返回单个JSON对象。字段kind="oral"，prompt至少8字，explanation至少40字，knowledgePoints为1到8个知识点，angle="机制"，rubric含required(1到10项)、alternatives(0到8项)、mistakes(0到8项)。只返回JSON，不使用Markdown。'
        : kind === "stream"
          ? "用三句话解释浏览器渲染过程，每句话至少十五个汉字。"
          : "用一句话回答：HTTP请求的作用是什么？";
    const completion = await call([{ role: "user", content: prompt }], {
      maxTokens: kind === "structured" ? 1600 : kind === "stream" ? 240 : 96,
      structured: kind === "structured",
      signal,
      observeStream: (value) => {
        evidence = value;
      },
    });
    signal.throwIfAborted();
    const base = {
      kind,
      checkedAt: new Date().toISOString(),
      latencyMs: Date.now() - started,
    };
    if (kind === "structured") {
      try {
        questionSchema.parse(JSON.parse(completion.text));
      } catch {
        return {
          ...base,
          status: "failed",
          detail: "响应未通过实际练习题结构校验；本次不增加修复调用。",
        };
      }
      return {
        ...base,
        status: "verified",
        detail: "生成内容已通过实际练习题结构校验。",
      };
    }
    if (kind === "stream") {
      const incremental =
        !!evidence &&
        evidence.arrivalGroups >= 2 &&
        evidence.chunks >= 2 &&
        evidence.firstDeltaMs !== null &&
        evidence.lastDeltaMs !== null &&
        evidence.lastDeltaMs - evidence.firstDeltaMs >= 40;
      return {
        ...base,
        status: incremental ? "verified" : "unverified",
        detail: incremental
          ? "已收到跨多个时间批次到达的正文增量。"
          : "本次正文集中到达，未验证连续流式体验；仅有SSE响应头不计为通过。",
        streamEvidence: evidence,
      };
    }
    return {
      ...base,
      status: completion.text.trim() ? "verified" : "failed",
      detail: completion.text.trim()
        ? "已完成一次短回复。"
        : "未返回可用正文。",
    };
  }
  return { status, prepare, reserve, execute };
}
