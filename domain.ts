export const SERVICE_TIER_PROVIDERS = [
  "openai",
  "openai-codex",
  "anthropic",
  "google",
  "google-vertex",
] as const;
export type ServiceTierProvider = (typeof SERVICE_TIER_PROVIDERS)[number];

export type ServiceTierName =
  | "fast"
  | "flex"
  | "priority"
  | "standard"
  | "ultrafast";
export type ServiceTierSpeed = "fast" | "ultrafast";
/** An omitted provider leaves the provider's default behavior unchanged. */
export type ServiceTierConfigSnapshot = Partial<
  Record<ServiceTierProvider, ServiceTierName>
>;

export type ServiceTierSelection = ServiceTierName | "";

/** Read-only policy input, independent of where settings are stored. */
export type ServiceTierSettings = Readonly<
  Partial<Record<ServiceTierProvider, ServiceTierSelection>>
>;

/** Only the model fields this extension needs, including untrusted inputs. */
export interface ServiceTierModel {
  readonly provider?: unknown;
  readonly api?: unknown;
  readonly baseUrl?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
}

export interface ServiceTier {
  name: ServiceTierName;
  value: string;
  /** Top-level body field; Google providers place their tiers elsewhere. */
  field?: "service_tier" | "speed";
  /**
   * Models known to accept this tier. Others get no tier, because the setting is
   * shared by all of a provider's models and would fail each of their requests.
   * Omitted when the provider decides.
   */
  supportsModel?: (modelId: string) => boolean;
  /** Still valid in saved settings, but no longer offered. */
  retired?: boolean;
}

export const DEFAULT_SERVICE_TIER_CONFIG: ServiceTierConfigSnapshot = {};

export interface ServiceTierProviderDefinition {
  label: string;
  api: string;
  /** Exact built-in endpoint; matched literally with `api` for account aliases. */
  baseUrl: string;
  tiers: readonly ServiceTier[];
  fastTier?: ServiceTierName;
  ultrafastTier?: ServiceTierName;
  /** Shown with the tiers in the settings editor. */
  note?: string;
}

function tier(
  name: ServiceTierName,
  value: string = name,
  options: Omit<ServiceTier, "name" | "value"> = {},
): ServiceTier {
  return { name, value, ...options };
}

// https://platform.claude.com/docs/en/build-with-claude/fast-mode#availability
// Lists the Claude API only: Opus 5.6 has fast mode on Google Cloud, not here,
// and Opus 5 needs a beta header plus access granted by Anthropic.
const ANTHROPIC_FAST_MODELS: readonly string[] = [
  "claude-fable-5-2",
  "claude-mythos-5-2",
  "claude-opus-5-5",
];

// https://developers.openai.com/api/docs/pricing (Flex)
// This list is final: OpenAI is retiring flex and won't add it to new models.
const OPENAI_FLEX_MODELS: readonly string[] = [
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.2",
  "gpt-5.1",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "o3",
];

function openaiSupportsFlex(modelId: string): boolean {
  // Dated snapshots, such as gpt-5.4-2026-03-05, share their model's tiers.
  return OPENAI_FLEX_MODELS.includes(modelId.replace(/-\d{4}-\d{2}-\d{2}$/, ""));
}

/**
 * Vertex AI serves Flex PayGo for Gemini 3.x only, unlike the Gemini API. It
 * also requires the `global` location, which can come from stored credentials
 * that extensions don't see, so that part is left to the user.
 */
function vertexSupportsFlex(modelId: string): boolean {
  return /^gemini-3[.-]/.test(modelId);
}

export const SERVICE_TIER_PROVIDER_DEFINITIONS: Record<
  ServiceTierProvider,
  ServiceTierProviderDefinition
> = {
  openai: {
    label: "OpenAI",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    tiers: [
      tier("flex", "flex", { supportsModel: openaiSupportsFlex }),
      tier("priority"),
      tier("ultrafast"),
    ],
    fastTier: "priority",
    ultrafastTier: "ultrafast",
  },
  "openai-codex": {
    label: "OpenAI Codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    tiers: [
      // The ChatGPT backend rejects flex: "Unsupported service_tier: flex".
      tier("flex", "flex", { supportsModel: () => false, retired: true }),
      tier("priority"),
      tier("ultrafast"),
    ],
    fastTier: "priority",
    ultrafastTier: "ultrafast",
  },
  anthropic: {
    label: "Anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    tiers: [
      // Fast mode bills at premium rates, so it is separate from `priority`,
      // which only permits using existing Priority Tier commitments.
      tier("fast", "fast", {
        field: "speed",
        supportsModel: (modelId) => ANTHROPIC_FAST_MODELS.includes(modelId),
      }),
      tier("priority", "auto"),
      tier("standard", "standard_only"),
    ],
    fastTier: "fast",
    note: "fast has premium pricing.",
  },
  google: {
    label: "Google Gemini",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    tiers: [tier("flex"), tier("priority")],
    fastTier: "priority",
  },
  "google-vertex": {
    label: "Google Vertex AI",
    api: "google-vertex",
    baseUrl: "https://{location}-aiplatform.googleapis.com",
    tiers: [
      tier("flex", "flex", { supportsModel: vertexSupportsFlex }),
      tier("priority"),
    ],
    fastTier: "priority",
  },
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isServiceTierProvider(
  value: unknown,
): value is ServiceTierProvider {
  return (
    typeof value === "string" &&
    (SERVICE_TIER_PROVIDERS as readonly string[]).includes(value)
  );
}

export function isServiceTierName(
  provider: ServiceTierProvider,
  value: unknown,
): value is ServiceTierName {
  return SERVICE_TIER_PROVIDER_DEFINITIONS[provider].tiers.some(
    (tier) => tier.name === value,
  );
}

export function modelSupportsServiceTier(
  model: ServiceTierModel | undefined,
): boolean {
  return getServiceTierProviderForModel(model) !== undefined;
}

export function getServiceTierProviderForModel(
  model: ServiceTierModel | undefined,
): ServiceTierProvider | undefined {
  if (!model) return undefined;
  if (isServiceTierProvider(model.provider)) {
    const definition = SERVICE_TIER_PROVIDER_DEFINITIONS[model.provider];
    return model.api === definition.api ? model.provider : undefined;
  }
  // Match additional accounts (e.g. `anthropic-2`) by exact API and built-in endpoint.
  return SERVICE_TIER_PROVIDERS.find((provider) => {
    const definition = SERVICE_TIER_PROVIDER_DEFINITIONS[provider];
    return (
      model.api === definition.api &&
      model.baseUrl === definition.baseUrl
    );
  });
}

export function getConfiguredServiceTier(
  config: ServiceTierSettings,
  provider: ServiceTierProvider | undefined,
): ServiceTierSelection {
  return provider ? (config[provider] ?? "") : "";
}

/** The configured tier, or "" when the model doesn't accept it. */
export function resolveEffectiveServiceTier(
  config: ServiceTierSettings,
  model: ServiceTierModel | undefined,
): ServiceTierSelection {
  const provider = getServiceTierProviderForModel(model);
  const name = getConfiguredServiceTier(config, provider);
  return provider && name && tierSupportsModel(getTier(provider, name), model)
    ? name
    : "";
}

function tierSupportsModel(
  serviceTier: ServiceTier | undefined,
  model: ServiceTierModel | undefined,
): boolean {
  if (!serviceTier) return false;
  if (!serviceTier.supportsModel) return true;
  return typeof model?.id === "string" && serviceTier.supportsModel(model.id);
}

function getTier(
  provider: ServiceTierProvider,
  serviceTierName: ServiceTierName,
): ServiceTier | undefined {
  return SERVICE_TIER_PROVIDER_DEFINITIONS[provider].tiers.find(
    (serviceTier) => serviceTier.name === serviceTierName,
  );
}

const VERTEX_SHARED_REQUEST_TYPE_HEADER = "X-Vertex-AI-LLM-Shared-Request-Type";

function setHeader(
  headers: Record<string, unknown>,
  name: string,
  value: string,
): Record<string, unknown> {
  const target = name.toLowerCase();
  const next: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) next[key] = entryValue;
  }
  next[name] = value;
  return next;
}

function applyPayloadServiceTier(
  payload: Record<string, unknown>,
  provider: ServiceTierProvider,
  { value, field = "service_tier" }: ServiceTier,
): Record<string, unknown> {
  if (provider === "google") {
    return {
      ...payload,
      config: {
        ...(isRecord(payload.config) ? payload.config : {}),
        serviceTier: value,
      },
    };
  }

  if (provider === "google-vertex") {
    // Vertex AI rejects or ignores body `serviceTier`; it selects PayGo tiers via HTTP header.
    const config = isRecord(payload.config) ? payload.config : {};
    const { serviceTier: _removed, ...restConfig } = config;
    const httpOptions = isRecord(config.httpOptions) ? config.httpOptions : {};
    const headers = isRecord(httpOptions.headers) ? httpOptions.headers : {};
    return {
      ...payload,
      config: {
        ...restConfig,
        httpOptions: {
          ...httpOptions,
          headers: setHeader(headers, VERTEX_SHARED_REQUEST_TYPE_HEADER, value),
        },
      },
    };
  }

  return { ...payload, [field]: value };
}

export function applyServiceTierToPayload(
  payload: unknown,
  config: ServiceTierSettings,
  model: ServiceTierModel | undefined,
): unknown | undefined {
  const provider = getServiceTierProviderForModel(model);
  const serviceTierName = resolveEffectiveServiceTier(config, model);
  if (!provider || !serviceTierName || !isRecord(payload)) return undefined;

  const serviceTier = getTier(provider, serviceTierName);
  if (!serviceTier) return undefined;

  return applyPayloadServiceTier(payload, provider, serviceTier);
}

/**
 * Whether Anthropic refused a request because the account can't pay for fast
 * mode: "Usage credits are required for fast mode." It arrives as a 429, so Pi
 * retries it like a rate limit although only standard speed can succeed. Real
 * fast mode rate limits don't mention credits.
 */
export function isFastModeRefusal(message: {
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
}): boolean {
  return (
    message.stopReason === "error" &&
    typeof message.errorMessage === "string" &&
    /fast mode/i.test(message.errorMessage) &&
    /credits?\b/i.test(message.errorMessage)
  );
}

export interface ServiceTierToggleResult {
  provider: ServiceTierProvider;
  serviceTier: ServiceTierSelection;
  enabled: boolean;
}

export function toggleServiceTierSpeed(
  config: ServiceTierSettings,
  model: ServiceTierModel | undefined,
  speed: ServiceTierSpeed = "fast",
): ServiceTierToggleResult | undefined {
  const provider = getServiceTierProviderForModel(model);
  if (!provider) return undefined;

  const definition = SERVICE_TIER_PROVIDER_DEFINITIONS[provider];
  const targetTier = speed === "ultrafast"
    ? definition.ultrafastTier
    : definition.fastTier;
  if (!targetTier || !tierSupportsModel(getTier(provider, targetTier), model)) {
    return undefined;
  }

  const current = getConfiguredServiceTier(config, provider);
  const enabled = current !== targetTier;
  const serviceTier = enabled ? targetTier : "";
  return {
    provider,
    serviceTier,
    enabled,
  };
}

export function setProviderServiceTier(
  config: ServiceTierConfigSnapshot,
  provider: ServiceTierProvider,
  value: ServiceTierSelection,
): ServiceTierConfigSnapshot {
  const next = { ...config };
  if (value === "") delete next[provider];
  else next[provider] = value;
  return next;
}
