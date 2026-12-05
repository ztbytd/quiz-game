import type { AiRun } from "./ai.ts";

export const memorySections = [
  "goals",
  "facts",
  "constraints",
  "decisions",
  "corrections",
  "openQuestions",
  "assumptions",
] as const;
export type MemorySection = (typeof memorySections)[number];
export interface MemorySource {
  messageId: string;
  quote: string;
}
export interface MemoryItem {
  text: string;
  sources: MemorySource[];
}
export type MemorySummary = Record<MemorySection, MemoryItem[]>;

export interface ConversationMemory {
  conversationId: string;
  version: number;
  enabled: boolean;
  autoEnabled?: boolean;
  automaticNotice?: string | null;
  fixedBackground: string;
  summary: MemorySummary | null;
  summaryOrigin: "model" | "user" | null;
  coveredThrough: string | null;
  coveredMessageCount?: number;
  coveredThroughMessageId?: string | null;
  updatedAt: string | null;
  latestRun: AiRun | null;
  inputByteLimit: number;
}
export interface MemoryUpdate {
  version: number;
  enabled?: boolean;
  autoEnabled?: boolean;
  fixedBackground?: string;
  summary?: MemorySummary | null;
}
export interface MemoryEstimateInput {
  version: number;
  throughMessageId?: string;
}
export interface MemoryEstimate {
  id: string;
  version: number;
  requestedThrough: string;
  coveredThrough: string;
  coveredMessageCount: number;
  remainingMessageCount: number;
  callCount: number;
  maxCalls: 2;
  maxOutputTokens: 1200;
  inputBytes: number;
  estimatedTokens: number;
  expiresAt: string;
  model: string;
  complete: boolean;
  warnings: string[];
}
export interface MemoryBuildInput {
  key: string;
  estimateId: string;
  version: number;
}
export interface MemoryRunResult {
  version: number;
  coveredThrough: string;
  coveredMessageCount: number;
}
export interface MemoryProgress {
  completedCalls: number;
  totalCalls: number;
}
export interface ContextNotice {
  usedMemory: boolean;
  memoryVersion: number | null;
  memoryCoveredThrough: string | null;
  includedMessageIds: string[];
  /** Messages represented by neither the active summary nor recent original text. */
  omittedMessages: number;
  /** Historical original messages not included verbatim; some may be summarized. */
  omittedOriginalMessages?: number;
  inputBytes: number;
  inputByteLimit: number;
  message: string | null;
}
