import { z } from "zod";
import type { Database, Sql } from "./db.ts";
import type {
  ConversationPage,
  HistoryMessage,
  MessagePage,
} from "../packages/contracts/history.ts";

export const historyCapabilities = { conversationHistory: 1 } as const;

export class HistoryError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "HistoryError";
    this.statusCode = statusCode;
    this.code = code;
  }
}
const invalidCursor = () =>
  new HistoryError(400, "INVALID_CURSOR", "历史位置已失效，请重新读取列表");
const querySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(30),
    q: z
      .string()
      .trim()
      .max(100)
      .refine((value) => !value.includes("\u0000"), "检索词不能包含空字符")
      .default(""),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .strict();
const messageQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(40),
    before: z.string().min(1).max(2048).optional(),
    after: z.string().min(1).max(2048).optional(),
    around: z.string().min(1).max(160).optional(),
  })
  .strict()
  .refine(
    (value) =>
      [value.before, value.after, value.around].filter(Boolean).length <= 1,
    "一次只能指定一个消息位置",
  );
const cursorBase = {
  owner: z.string().min(1).max(160),
  generation: z.string().regex(/^[a-f0-9]{32}$/),
};
const listCursorSchema = z
  .object({
    kind: z.literal("conversations"),
    ...cursorBase,
    revision: z.string().regex(/^\d{1,19}$/),
    q: z.string().max(100),
    time: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
    id: z.string().min(1).max(160),
  })
  .strict();
const messageCursorSchema = z
  .object({
    kind: z.literal("messages"),
    ...cursorBase,
    conversation: z.string().min(1).max(160),
    sequence: z.string().regex(/^[1-9]\d{0,18}$/),
  })
  .strict();
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
function decode<T>(value: string, schema: z.ZodType<T>): T {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    return schema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
  } catch {
    throw invalidCursor();
  }
}
function excerpt(text: string, query: string) {
  const position = text.toLowerCase().indexOf(query.toLowerCase());
  const characters = Array.from(text);
  const point = position < 0 ? 0 : Array.from(text.slice(0, position)).length;
  const start = Math.max(0, point - 35);
  const content = characters.slice(start, start + 158).join("");
  return (
    (start ? "…" : "") + content + (start + 158 < characters.length ? "…" : "")
  );
}
function message(row: any): HistoryMessage {
  return {
    id: row.id,
    role: row.role,
    text: row.text,
    result: row.result?.type ? undefined : row.result,
    report: row.result?.type === "report" ? row.result.report : undefined,
    interviewStep:
      row.result?.type === "interview_step" ? row.result.state : undefined,
    runId: row.run_id,
    createdAt: row.created_at,
    sequence: String(row.sequence),
  };
}
async function catalog(tx: Sql, owner: string) {
  await tx.query(
    "INSERT INTO conversation_catalogs(owner) VALUES($1) ON CONFLICT(owner) DO NOTHING",
    [owner],
  );
  return (
    await tx.query(
      "SELECT revision::text AS revision,generation FROM conversation_catalogs WHERE owner=$1 FOR SHARE",
      [owner],
    )
  ).rows[0] as { revision: string; generation: string };
}
async function timed<T>(db: Database, work: (tx: Sql) => Promise<T>) {
  try {
    return await db.transaction(async (tx) => {
      await tx.query("SET LOCAL statement_timeout='5s'");
      return work(tx);
    });
  } catch (error: any) {
    if (error.code === "57014")
      throw new HistoryError(
        503,
        "HISTORY_TIMEOUT",
        "检索超时，请缩小关键词后重试",
      );
    throw error;
  }
}

export function createConversationHistory(db: Database) {
  async function list(
    owner: string,
    input: unknown,
  ): Promise<ConversationPage> {
    const query = querySchema.parse(input);
    const cursor = query.cursor
      ? decode(query.cursor, listCursorSchema)
      : undefined;
    if (cursor) {
      const date = new Date(cursor.time);
      if (
        cursor.owner !== owner ||
        cursor.q !== query.q ||
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 19) !== cursor.time.slice(0, 19) ||
        cursor.time.startsWith("0000")
      )
        throw invalidCursor();
    }
    return timed(db, async (tx) => {
      const state = await catalog(tx, owner);
      if (
        cursor &&
        (cursor.generation !== state.generation ||
          cursor.revision !== state.revision)
      )
        throw new HistoryError(
          409,
          "LIST_CHANGED",
          "会话列表已更新，请刷新结果",
        );
      const params: any[] = [owner];
      const conditions = ["c.owner=$1"];
      let matching = "",
        columns = "";
      if (query.q) {
        params.push("%" + query.q.replace(/[!%_]/g, "!$&") + "%");
        matching = `LEFT JOIN LATERAL (
          SELECT m.id,m.text FROM messages m WHERE m.conversation_id=c.id
          AND m.text ILIKE $2 ESCAPE '!' ORDER BY m.sequence DESC LIMIT 1
        ) hit ON true`;
        columns =
          ",c.title ILIKE $2 ESCAPE '!' AS title_match,hit.id AS match_message_id,hit.text AS match_text";
        conditions.push("(c.title ILIKE $2 ESCAPE '!' OR hit.id IS NOT NULL)");
      }
      if (cursor) {
        params.push(cursor.time, cursor.id);
        conditions.push(
          `(c.updated_at,c.id COLLATE "C") < ($${params.length - 1}::timestamptz,$${params.length}::text COLLATE "C")`,
        );
      }
      params.push(query.limit + 1);
      const rows = (
        await tx.query(
          `SELECT c.*,to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time${columns}
        FROM conversations c ${matching} WHERE ${conditions.join(" AND ")}
        ORDER BY c.updated_at DESC,c.id COLLATE "C" DESC LIMIT $${params.length}`,
          params,
        )
      ).rows;
      const hasMore = rows.length > query.limit;
      const visible = rows.slice(0, query.limit);
      const tail = visible.at(-1);
      return {
        items: visible.map((row) => {
          const {
            cursor_time,
            title_match,
            match_message_id,
            match_text,
            ...conversation
          } = row;
          return {
            ...conversation,
            ...(query.q
              ? {
                  matchType: title_match
                    ? ("title" as const)
                    : ("message" as const),
                  messageId: title_match ? null : match_message_id,
                  excerpt: excerpt(
                    title_match ? row.title : match_text,
                    query.q,
                  ),
                }
              : {}),
          };
        }),
        hasMore,
        nextCursor:
          hasMore && tail
            ? encode({
                kind: "conversations",
                owner,
                generation: state.generation,
                revision: state.revision,
                q: query.q,
                time: tail.cursor_time,
                id: tail.id,
              })
            : null,
        listRevision: state.revision,
        generation: state.generation,
      };
    });
  }

  async function messages(
    owner: string,
    conversationId: string,
    input: unknown,
  ): Promise<MessagePage> {
    const query = messageQuerySchema.parse(input);
    const raw = query.before || query.after;
    const cursor = raw ? decode(raw, messageCursorSchema) : undefined;
    if (
      cursor &&
      (cursor.owner !== owner ||
        cursor.conversation !== conversationId ||
        BigInt(cursor.sequence) > 9223372036854775807n)
    )
      throw invalidCursor();
    return timed(db, async (tx) => {
      const state = await catalog(tx, owner);
      if (cursor && cursor.generation !== state.generation)
        throw invalidCursor();
      const conversation = (
        await tx.query("SELECT * FROM conversations WHERE id=$1 AND owner=$2", [
          conversationId,
          owner,
        ])
      ).rows[0];
      if (!conversation)
        throw new HistoryError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
      if (
        cursor &&
        !(
          await tx.query(
            "SELECT id FROM messages WHERE conversation_id=$1 AND sequence=$2::bigint",
            [conversationId, cursor.sequence],
          )
        ).rows.length
      )
        throw invalidCursor();
      const columns = "m.*,m.sequence::text AS sequence";
      let rows: any[];
      if (query.around) {
        const target = (
          await tx.query(
            "SELECT sequence::text AS sequence FROM messages WHERE conversation_id=$1 AND id=$2",
            [conversationId, query.around],
          )
        ).rows[0];
        if (!target)
          throw new HistoryError(404, "MESSAGE_NOT_FOUND", "目标消息不存在");
        const older = (
          await tx.query(
            `SELECT ${columns} FROM messages m WHERE conversation_id=$1 AND sequence<=$2::bigint ORDER BY m.sequence DESC LIMIT $3`,
            [conversationId, target.sequence, Math.ceil(query.limit / 2)],
          )
        ).rows;
        const newer = (
          await tx.query(
            `SELECT ${columns} FROM messages m WHERE conversation_id=$1 AND sequence>$2::bigint ORDER BY m.sequence ASC LIMIT $3`,
            [conversationId, target.sequence, query.limit - older.length],
          )
        ).rows;
        if (older.length + newer.length < query.limit) {
          const rest = (
            await tx.query(
              `SELECT ${columns} FROM messages m WHERE conversation_id=$1 AND sequence<$2::bigint ORDER BY m.sequence DESC LIMIT $3`,
              [
                conversationId,
                older.at(-1)!.sequence,
                query.limit - older.length - newer.length,
              ],
            )
          ).rows;
          older.push(...rest);
        }
        rows = [...older.reverse(), ...newer];
      } else if (query.after) {
        rows = (
          await tx.query(
            `SELECT ${columns} FROM messages m WHERE conversation_id=$1 AND sequence>$2::bigint ORDER BY m.sequence ASC LIMIT $3`,
            [conversationId, cursor!.sequence, query.limit],
          )
        ).rows;
      } else {
        const params: any[] = [conversationId];
        let condition = "";
        if (query.before) {
          params.push(cursor!.sequence);
          condition = "AND sequence<$2::bigint";
        }
        params.push(query.limit);
        rows = (
          await tx.query(
            `SELECT ${columns} FROM messages m WHERE conversation_id=$1 ${condition} ORDER BY m.sequence DESC LIMIT $${params.length}`,
            params,
          )
        ).rows.reverse();
      }
      const first = rows[0]?.sequence || cursor?.sequence;
      const last = rows.at(-1)?.sequence || cursor?.sequence;
      const bounds = first
        ? (
            await tx.query(
              "SELECT EXISTS(SELECT 1 FROM messages WHERE conversation_id=$1 AND sequence<$2::bigint) AS older,EXISTS(SELECT 1 FROM messages WHERE conversation_id=$1 AND sequence>$3::bigint) AS newer",
              [conversationId, first, last],
            )
          ).rows[0]
        : { older: false, newer: false };
      const at = (sequence: string) =>
        encode({
          kind: "messages",
          owner,
          generation: state.generation,
          conversation: conversationId,
          sequence,
        });
      return {
        conversation,
        messages: rows.map(message),
        runs: (
          await tx.query(
            "SELECT * FROM runs WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 10",
            [conversationId],
          )
        ).rows,
        previousCursor: bounds.older ? at(first) : null,
        nextCursor: bounds.newer ? at(last) : null,
        hasOlder: bounds.older,
        hasNewer: bounds.newer,
      };
    });
  }
  return { list, messages };
}
