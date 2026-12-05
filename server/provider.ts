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
    }).catch((error: any) => {
      throw new Error(
        "无法连接模型服务" +
          (error.cause?.code ? "（" + error.cause.code + "）" : ""),
        { cause: error },
      );
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(
        new Error(`模型服务返回 ${response.status}，请检查模型配置或稍后重试`),
        { upstreamRejected: true },
      );
    }
    if (response.headers.get("content-type")?.includes("application/json")) {
      const data: any = await response.json().catch(() => {
        throw new Error("模型响应格式不正确");
      });
      const text = data.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text.trim())
        throw new Error("模型未返回可用内容");
      options.observeStream?.({
        chunks: 0,
        arrivalGroups: 0,
        firstDeltaMs: null,
        lastDeltaMs: null,
      });
      return { text, tokens: data.usage?.total_tokens || 0 };
    }
    if (!response.body) throw new Error("模型未返回响应流");
    let text = "",
      tokens = 0,
      buffer = "",
      finished = false;
    let chunks = 0,
      arrivalGroups = 0,
      firstDeltaMs: number | null = null,
      lastDeltaMs: number | null = null;
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        buffer += item.value;
        let contentInThisRead = false;
        let split: number;
        while ((split = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, split).trim();
          buffer = buffer.slice(split + 1);
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (raw === "[DONE]") {
            finished = true;
            continue;
          }
          if (!raw) continue;
          let part: any;
          try {
            part = JSON.parse(raw);
          } catch {
            throw new Error("模型响应格式不正确");
          }
          if (part.error) throw new Error("模型响应中断");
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
            throw new Error("模型输出达到长度上限，请缩小本次任务范围");
          if (part.choices?.[0]?.finish_reason) finished = true;
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (!finished || !text.trim())
      throw new Error("模型输出未完成，请查看已接收的内容");
    options.observeStream?.({
      chunks,
      arrivalGroups,
      firstDeltaMs,
      lastDeltaMs,
    });
    return { text, tokens };
  };
}
