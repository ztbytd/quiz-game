export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  tokenLimitField?: "max_tokens" | "max_completion_tokens";
  request?: (url: URL, options: RequestInit) => Promise<Response>;
}
export interface Completion {
  text: string;
  tokens: number;
}
interface ProviderEvidence {
  stage: "connection" | "headers" | "json" | "stream";
  reason:
    | "transport"
    | "aborted"
    | "timeout"
    | "http"
    | "format"
    | "empty"
    | "interrupted"
    | "length";
  elapsedMs: number;
  chunks: number;
  status?: number;
  code?: string;
}
export class ProviderError extends Error {
  readonly evidence: ProviderEvidence;
  readonly upstreamRejected: boolean;
  constructor(message: string, evidence: ProviderEvidence) {
    super(message);
    this.evidence = evidence;
    this.upstreamRejected = evidence.reason === "http";
  }
}
export interface StreamEvidence {
  chunks: number;
  arrivalGroups: number;
  firstDeltaMs: number | null;
  lastDeltaMs: number | null;
}
export type Complete = (
  messages: Array<{ role: string; content: string }>,
  options: {
    structured?: boolean;
    maxTokens: number;
    signal: AbortSignal;
    delta?: (text: string) => Promise<void>;
    observeStream?: (evidence: StreamEvidence) => void;
  },
) => Promise<Completion>;
export function provider(config: ProviderConfig): Complete {
  const url = new URL(config.baseUrl.replace(/\/$/, "") + "/chat/completions");
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\./.test(url.hostname);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && (loopback || config.request))
  )
    throw new Error("模型接口必须使用 HTTPS");
  const deepseek =
    url.hostname === "api.deepseek.com" ||
    /^deepseek-(?:v4(?:\.\d+)?-(?:flash|pro)|flash)$/i.test(config.model);
  return async (messages, options) => {
    const startedAt = Date.now();
    let chunks = 0;
    let status: number | undefined;
    const failure = (
      message: string,
      stage: ProviderEvidence["stage"],
      reason: ProviderEvidence["reason"],
    ) =>
      new ProviderError(message, {
        stage,
        reason,
        elapsedMs: Date.now() - startedAt,
        chunks,
        status,
      });
    const transport = (stage: ProviderEvidence["stage"], cause: unknown) => {
      const error = options.signal.aborted
        ? failure(
            "模型请求已中止",
            stage,
            options.signal.reason?.name === "TimeoutError"
              ? "timeout"
              : "aborted",
          )
        : failure("模型连接中断", stage, "transport");
      const native =
        cause instanceof Error && cause.cause ? cause.cause : cause;
      const code =
        native && typeof native === "object" && "code" in native
          ? native.code
          : undefined;
      if (
        typeof code === "string" &&
        /^(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)$/.test(
          code,
        )
      )
        error.evidence.code = code;
      return error;
    };
    const response = await (config.request || fetch)(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      signal: options.signal,
      redirect: "error",
      body: JSON.stringify({
        model: config.model,
        messages,
        stream: true,
        ...(deepseek
          ? { max_tokens: options.maxTokens, thinking: { type: "disabled" } }
          : {
              [config.tokenLimitField || "max_completion_tokens"]:
                options.maxTokens,
            }),
        stream_options: { include_usage: true },
        ...(options.structured
          ? { response_format: { type: "json_object" } }
          : {}),
      }),
    }).catch((cause) => {
      throw transport("connection", cause);
    });
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failure(
        `模型服务返回 ${response.status}，请检查模型配置或稍后重试`,
        "headers",
        "http",
      );
    }
    if (response.headers.get("content-type")?.includes("application/json")) {
      const data: any = await response.json().catch((error) => {
        throw error instanceof SyntaxError
          ? failure("模型响应格式不正确", "json", "format")
          : transport("json", error);
      });
      const text = data?.choices?.[0]?.message?.content;
      if (data?.choices?.[0]?.finish_reason === "length")
        throw failure(
          "模型输出达到长度上限，请缩小本次任务范围",
          "json",
          "length",
        );
      if (typeof text !== "string" || !text.trim())
        throw failure("模型未返回可用内容", "json", "empty");
      options.observeStream?.({
        chunks: 0,
        arrivalGroups: 0,
        firstDeltaMs: null,
        lastDeltaMs: null,
      });
      return { text, tokens: data.usage?.total_tokens || 0 };
    }
    if (!response.body) throw failure("模型未返回响应流", "headers", "empty");
    let text = "",
      tokens = 0,
      buffer = "",
      finished = false;
    let arrivalGroups = 0,
      firstDeltaMs: number | null = null,
      lastDeltaMs: number | null = null;
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    try {
      readStream: while (true) {
        const item = await reader.read().catch((error) => {
          throw transport("stream", error);
        });
        buffer += item.done ? "\n" : item.value;
        let contentInThisRead = false;
        let split: number;
        while ((split = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, split).trim();
          buffer = buffer.slice(split + 1);
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (raw === "[DONE]") {
            finished = true;
            void reader.cancel().catch(() => {});
            break readStream;
          }
          if (!raw) continue;
          let part: any;
          try {
            part = JSON.parse(raw);
          } catch {
            throw failure("模型响应格式不正确", "stream", "format");
          }
          if (!part || typeof part !== "object")
            throw failure("模型响应格式不正确", "stream", "format");
          if (part.error)
            throw failure("模型响应中断", "stream", "interrupted");
          tokens = part.usage?.total_tokens || tokens;
          const value = part.choices?.[0]?.delta?.content;
          if (typeof value === "string" && value) {
            chunks++;
            if (!contentInThisRead) {
              contentInThisRead = true;
              arrivalGroups++;
              lastDeltaMs = Date.now() - startedAt;
              firstDeltaMs ??= lastDeltaMs;
            }
            text += value;
            await options.delta?.(text);
          }
          if (part.choices?.[0]?.finish_reason === "length")
            throw failure(
              "模型输出达到长度上限，请缩小本次任务范围",
              "stream",
              "length",
            );
          if (part.choices?.[0]?.finish_reason) finished = true;
        }
        if (item.done) break;
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (!finished || !text.trim())
      throw failure(
        "模型输出未完成，请查看已接收的内容",
        "stream",
        text.trim() ? "interrupted" : "empty",
      );
    options.observeStream?.({
      chunks,
      arrivalGroups,
      firstDeltaMs,
      lastDeltaMs,
    });
    return { text, tokens };
  };
}
