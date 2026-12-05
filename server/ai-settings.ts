import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { z } from "zod";
import type { Database } from "./db.ts";
import { provider, type Complete, type ProviderConfig } from "./provider.ts";
import { tokenLimitField } from "./provider-defaults.ts";
import {
  normalizeProviderUrl,
  personalProviderRequest,
} from "./provider-request.ts";

const inputSchema = z
  .object({
    baseUrl: z.string().trim().min(1).max(2048),
    model: z.string().trim().min(1).max(200),
    apiKey: z.string().trim().max(8192).optional(),
  })
  .strict();
const unavailable =
  "个人 AI 设置尚未启用，请部署者配置 AI_CONFIG_ENCRYPTION_KEY。";
export class AiSettingsError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "AiSettingsError";
    this.statusCode = statusCode;
  }
}
const settingsError = (statusCode: number, message: string) =>
  new AiSettingsError(statusCode, message);
const defaultUrl = "https://api.deepseek.com/v1";
const defaultModel = "deepseek-flash";
interface SettingsRow {
  owner: string;
  base_url: string;
  model: string;
  api_key_cipher: string;
  key_hint: string;
  updated_at: string;
}
interface SettingsOptions {
  db: Database;
  complete?: Complete;
  defaultConfig?: ProviderConfig;
  encryptionKey?: string;
  allowPrivateUrls?: boolean;
  dailyTokens: number;
  providerFactory?: (config: ProviderConfig) => Complete;
}
export interface AiSettingsStatus {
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
  allowPrivateUrls: boolean;
  enabled: boolean;
  message?: string;
  discoveryAvailable?: boolean;
  capabilityChecksAvailable?: boolean;
}

export function createAiSettings(options: SettingsOptions) {
  let encryptionKey: Buffer | undefined;
  if (options.encryptionKey) {
    const decoded = Buffer.from(options.encryptionKey, "base64");
    if (
      decoded.length === 32 &&
      decoded.toString("base64") === options.encryptionKey
    )
      encryptionKey = decoded;
  }
  const available = !!encryptionKey;
  const allowPrivateUrls = !!options.allowPrivateUrls;
  const make = options.providerFactory || provider;
  const read = async (owner: string): Promise<SettingsRow | undefined> =>
    (
      await options.db.query("SELECT * FROM user_ai_settings WHERE owner=$1", [
        owner,
      ])
    ).rows[0];
  const encrypt = (owner: string, value: string) => {
    if (!encryptionKey) throw settingsError(503, unavailable);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
    cipher.setAAD(Buffer.from("zhixu:ai-settings:v1:" + owner));
    const encrypted = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    return [
      "v1",
      iv.toString("base64"),
      cipher.getAuthTag().toString("base64"),
      encrypted.toString("base64"),
    ].join(":");
  };
  const decrypt = (owner: string, value: string) => {
    if (!encryptionKey) throw settingsError(503, unavailable);
    try {
      const [version, nonce, tag, data, extra] = value.split(":");
      if (version !== "v1" || !nonce || !tag || !data || extra)
        throw new Error();
      const decipher = createDecipheriv(
        "aes-256-gcm",
        encryptionKey,
        Buffer.from(nonce, "base64"),
      );
      decipher.setAAD(Buffer.from("zhixu:ai-settings:v1:" + owner));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(data, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw settingsError(
        503,
        "个人 AI 密钥无法读取，请重新填写 Key 或恢复原加密配置。",
      );
    }
  };
  function config(
    baseUrl: string,
    model: string,
    apiKey: string,
  ): ProviderConfig {
    const normalized = normalizeProviderUrl(baseUrl, allowPrivateUrls);
    if (
      /[\u0000-\u001f\u007f]/.test(model) ||
      /[\u0000-\u001f\u007f]/.test(apiKey)
    )
      throw settingsError(400, "模型名称和 Key 不能包含控制字符");
    return {
      baseUrl: normalized,
      model,
      apiKey,
      tokenLimitField: tokenLimitField(normalized),
      request: personalProviderRequest(allowPrivateUrls),
    };
  }
  function identity(row?: SettingsRow) {
    const model = row?.model || options.defaultConfig?.model || defaultModel;
    const baseUrl =
      row?.base_url || options.defaultConfig?.baseUrl || defaultUrl;
    // Only a digest leaves the configuration manager; credentials stay in its closure.
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify(
          row
            ? { source: "personal", model, baseUrl, cipher: row.api_key_cipher }
            : {
                source: "site",
                model,
                baseUrl,
                key: options.defaultConfig?.apiKey || "injected-provider",
              },
        ),
      )
      .digest("hex");
    return {
      fingerprint,
      model,
      baseUrl: (() => {
        try {
          const publicUrl = new URL(baseUrl);
          publicUrl.username =
            publicUrl.password =
            publicUrl.search =
            publicUrl.hash =
              "";
          return publicUrl.href.replace(/\/+$/, "");
        } catch {
          return defaultUrl;
        }
      })(),
      configured: !!row || !!options.complete,
    };
  }
  async function describe(owner: string) {
    return identity(await read(owner));
  }
  async function capture(owner: string) {
    const row = await read(owner);
    const complete = row
      ? make(
          config(row.base_url, row.model, decrypt(owner, row.api_key_cipher)),
        )
      : options.complete;
    return { ...identity(row), complete };
  }
  async function resolve(owner: string) {
    return (await capture(owner)).complete;
  }
  async function enabled(owner: string) {
    if (options.dailyTokens <= 0) return false;
    try {
      return !!(await resolve(owner));
    } catch {
      return false;
    }
  }
  const publicDefaultUrl = () => {
    try {
      const value = new URL(options.defaultConfig?.baseUrl || defaultUrl);
      value.username = value.password = value.search = value.hash = "";
      return value.href.replace(/\/+$/, "");
    } catch {
      return defaultUrl;
    }
  };
  async function status(owner: string): Promise<AiSettingsStatus> {
    const row = await read(owner);
    let usable = !!options.complete;
    let message: string | undefined = available ? undefined : unavailable;
    if (row) {
      try {
        make(
          config(row.base_url, row.model, decrypt(owner, row.api_key_cipher)),
        );
        usable = true;
      } catch (error) {
        usable = false;
        message = (error as Error).message;
      }
    }
    const siteUrl = publicDefaultUrl(),
      siteModel = options.defaultConfig?.model || defaultModel;
    return {
      source: row ? "personal" : options.complete ? "site" : "none",
      configured: !!row,
      baseUrl: row?.base_url || siteUrl,
      model: row?.model || siteModel,
      hasKey: !!row?.api_key_cipher,
      keyHint: row?.key_hint || null,
      defaultConfigured: !!options.complete,
      defaultBaseUrl: siteUrl,
      defaultModel: siteModel,
      configurationAvailable: available,
      allowPrivateUrls,
      enabled: usable && options.dailyTokens > 0,
      discoveryAvailable: true,
      capabilityChecksAvailable: true,
      ...(message ? { message } : {}),
    };
  }
  async function draft(owner: string, input: unknown) {
    if (!available) throw settingsError(503, unavailable);
    const value = inputSchema.parse(input);
    const row = value.apiKey ? undefined : await read(owner);
    const key = value.apiKey || (row ? decrypt(owner, row.api_key_cipher) : "");
    if (!key) throw settingsError(400, "首次配置个人 AI 时请填写 API Key");
    return config(value.baseUrl, value.model, key);
  }
  async function save(owner: string, input: unknown) {
    if (!available) throw settingsError(503, unavailable);
    const value = inputSchema.parse(input);
    await options.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      const row = (
        await tx.query("SELECT * FROM user_ai_settings WHERE owner=$1", [owner])
      ).rows[0];
      const key =
        value.apiKey || (row ? decrypt(owner, row.api_key_cipher) : "");
      if (!key) throw settingsError(400, "首次配置个人 AI 时请填写 API Key");
      const next = config(value.baseUrl, value.model, key);
      await tx.query(
        `INSERT INTO user_ai_settings(owner,base_url,model,api_key_cipher,key_hint) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(owner) DO UPDATE SET base_url=EXCLUDED.base_url,model=EXCLUDED.model,api_key_cipher=EXCLUDED.api_key_cipher,key_hint=EXCLUDED.key_hint,updated_at=now()`,
        [
          owner,
          next.baseUrl,
          next.model,
          encrypt(owner, key),
          key.length >= 12 ? "••••" + key.slice(-4) : "••••",
        ],
      );
      await tx.query(
        "INSERT INTO audits(actor,action,target,detail) VALUES($1,'ai-settings.update',$1,$2)",
        [owner, JSON.stringify({ keyChanged: !!value.apiKey })],
      );
    });
    return status(owner);
  }
  async function clear(owner: string) {
    await options.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      await tx.query("DELETE FROM user_ai_settings WHERE owner=$1", [owner]);
      await tx.query(
        "INSERT INTO audits(actor,action,target,detail) VALUES($1,'ai-settings.clear',$1,'{}')",
        [owner],
      );
    });
    return status(owner);
  }
  async function test(owner: string, input: unknown) {
    const selected = await draft(owner, input);
    const started = Date.now();
    const signal = AbortSignal.timeout(20_000);
    try {
      await make(selected)(
        [{ role: "user", content: "Reply with OK in one short sentence." }],
        {
          maxTokens: 16,
          signal,
        },
      );
      return {
        ok: true,
        model: selected.model,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      const aborted =
        signal.aborted ||
        (error as Error).name === "AbortError" ||
        (error as Error).name === "TimeoutError";
      throw settingsError(
        502,
        aborted
          ? "连接测试超时，请检查接口地址后重试"
          : "连接测试失败，请检查接口地址、模型和 Key",
      );
    }
  }
  const modelCache = new Map<string, { until: number; items: string[] }>();
  async function models(owner: string, input?: unknown) {
    const row = input ? undefined : await read(owner);
    const selected = input
      ? await draft(owner, input)
      : row
        ? config(row.base_url, row.model, decrypt(owner, row.api_key_cipher))
        : options.defaultConfig
          ? config(
              options.defaultConfig.baseUrl,
              options.defaultConfig.model,
              options.defaultConfig.apiKey,
            )
          : undefined;
    if (!selected) throw settingsError(503, "请先配置接口地址和 Key");
    const cacheKey = createHash("sha256")
      .update(JSON.stringify([owner, selected.baseUrl, selected.apiKey]))
      .digest("hex");
    const cached = modelCache.get(cacheKey);
    if (cached && cached.until > Date.now())
      return { items: cached.items, cached: true };
    try {
      const response = await personalProviderRequest(allowPrivateUrls)(
        new URL(selected.baseUrl + "/models"),
        {
          method: "GET",
          headers: { Authorization: "Bearer " + selected.apiKey },
          signal: AbortSignal.timeout(15000),
          redirect: "error",
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const raw: any = await response.json();
      if (!Array.isArray(raw.data)) throw new Error();
      const items = [
        ...new Set<string>(
          raw.data
            .map((item: any) => item?.id)
            .filter(
              (item: unknown): item is string =>
                typeof item === "string" &&
                item.trim().length > 0 &&
                item.length <= 200 &&
                !/[\u0000-\u001f\u007f]/.test(item),
            ),
        ),
      ]
        .slice(0, 500)
        .sort();
      if (modelCache.size > 100) modelCache.clear();
      modelCache.set(cacheKey, { until: Date.now() + 5 * 60_000, items });
      return { items, cached: false };
    } catch {
      throw settingsError(
        502,
        "该服务暂时无法读取模型列表，可继续手动填写模型名称。",
      );
    }
  }
  return {
    status,
    save,
    clear,
    test,
    models,
    resolve,
    describe,
    capture,
    enabled,
    configurationAvailable: available,
  };
}
