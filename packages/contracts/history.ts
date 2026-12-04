import type { AiMessage, AiRun, Conversation } from "./ai.ts";

export interface HistoryConversation extends Conversation {
  matchType?: "title" | "message";
  messageId?: string | null;
  excerpt?: string;
}
export interface ConversationPage {
  items: HistoryConversation[];
  nextCursor: string | null;
  hasMore: boolean;
  listRevision: string;
  generation: string;
}
export interface HistoryMessage extends AiMessage {
  sequence: string;
}
export interface MessagePage {
  conversation: Conversation;
  messages: HistoryMessage[];
  runs: AiRun[];
  previousCursor: string | null;
  nextCursor: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
}
