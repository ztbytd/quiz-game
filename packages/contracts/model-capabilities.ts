import type { AiRun } from "./ai.ts";
export const capabilityKinds = ["chat", "stream", "structured"] as const;
export type CapabilityKind = (typeof capabilityKinds)[number];
export interface CapabilityResult {
  kind: CapabilityKind;
  status: "verified" | "failed" | "unverified";
  checkedAt: string;
  detail: string;
  latencyMs?: number;
  streamEvidence?: {
    chunks: number;
    arrivalGroups: number;
    firstDeltaMs: number | null;
    lastDeltaMs: number | null;
  };
}
export interface CapabilityCheck {
  kind: CapabilityKind;
  result: CapabilityResult;
  run: AiRun | null;
}
export interface ModelCapabilities {
  fingerprint: string;
  configured: boolean;
  model: string;
  baseUrl: string;
  checks: CapabilityCheck[];
}
