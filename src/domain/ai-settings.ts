export interface AiSettings {
  source: "personal" | "site" | "none";
  configured: boolean;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyHint: string | null;
  defaultConfigured: boolean;
  defaultBaseUrl: string;
  defaultModel: string;
  configurationAvailable: boolean;
  allowPrivateUrls?: boolean;
  enabled: boolean;
  message?: string;
}

export interface AiSettingsInput {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface AiSettingsTest {
  ok: true;
  model: string;
  latencyMs: number;
}
