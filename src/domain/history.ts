import type { AiMessage } from "../../packages/contracts/ai";
import type { HistoryConversation } from "../../packages/contracts/history";
export type {
  HistoryConversation,
  ConversationPage,
  MessagePage,
} from "../../packages/contracts/history";

export function mergeConversationPages(
  existing: HistoryConversation[],
  incoming: HistoryConversation[],
): HistoryConversation[] {
  const rows = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) rows.set(row.id, row);
  return [...rows.values()];
}
export function mergeMessagePages(
  existing: AiMessage[],
  incoming: AiMessage[],
) {
  const rows = new Map(existing.map((row) => [row.id, row]));
  for (const row of incoming) rows.set(row.id, row);
  return [...rows.values()].sort((a, b) => {
    if (
      a.sequence &&
      b.sequence &&
      /^\d+$/.test(a.sequence) &&
      /^\d+$/.test(b.sequence)
    ) {
      const left = BigInt(a.sequence),
        right = BigInt(b.sequence);
      if (left !== right) return left < right ? -1 : 1;
    }
    const time = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    return Number.isFinite(time) && time !== 0
      ? time
      : a.id.localeCompare(b.id);
  });
}
