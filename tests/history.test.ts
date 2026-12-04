import { describe, expect, it } from "vitest";
import {
  mergeConversationPages,
  mergeMessagePages,
} from "../src/domain/history";
import type { AiMessage, Conversation } from "../packages/contracts/ai";

const message = (id: string, sequence: string, text = id): AiMessage => ({
  id,
  sequence,
  text,
  role: "assistant",
  createdAt: "2026-12-05T00:00:00Z",
});
const conversation = (id: string, title = id): Conversation => ({
  id,
  title,
  mode: "chat",
  context: {},
  updated_at: "2026-12-05T00:00:00Z",
});
describe("history page merging", () => {
  it("deduplicates overlapping conversation pages while retaining the reading order", () => {
    const rows = mergeConversationPages(
      [conversation("a"), conversation("b")],
      [conversation("b", "renamed"), conversation("c")],
    );
    expect(rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(rows[1]?.title).toBe("renamed");
  });
  it("orders message cursors beyond JavaScript integer precision without rounding", () => {
    const rows = mergeMessagePages(
      [message("c", "9007199254740993")],
      [message("b", "9007199254740992"), message("a", "9007199254740991")],
    );
    expect(rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
  });
  it("updates a completed message exactly once across overlapping pages", () => {
    const rows = mergeMessagePages(
      [message("a", "1", "partial"), message("b", "2")],
      [message("a", "1", "completed"), message("c", "3")],
    );
    expect(rows.map((row) => row.text)).toEqual(["completed", "b", "c"]);
  });
  it("supports legacy timestamps and stable IDs when no sequence was supplied", () => {
    const rows = mergeMessagePages(
      [{ ...message("b", ""), sequence: undefined }],
      [{ ...message("a", ""), sequence: undefined }],
    );
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
  });
});
