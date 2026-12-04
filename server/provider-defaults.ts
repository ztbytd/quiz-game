import type { ProviderConfig } from "./provider.ts";

export function tokenLimitField(
  baseUrl: string,
): ProviderConfig["tokenLimitField"] {
  return new URL(baseUrl).hostname === "api.openai.com"
    ? "max_completion_tokens"
    : "max_tokens";
}
