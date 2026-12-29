import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  applyServiceTierToPayload,
  isFastModeRefusal,
  isRecord,
  isServiceTierName,
  isServiceTierProvider,
  type ServiceTierConfigSnapshot,
  type ServiceTierModel,
  type ServiceTierProvider,
  type ServiceTierSelection,
  type ServiceTierSettings,
} from "./domain.ts";
import {
  mergeServiceTierSettings,
  restoreServiceTierOverrides,
} from "./session-state.ts";

interface AgentIdentity {
  readonly sessionId?: string;
  readonly agent?: { readonly id: string };
}

/** Agent ids are only unique within their session. */
function agentKey(ctx: AgentIdentity): string {
  return `${ctx.sessionId}:${ctx.agent?.id}`;
}

/** Structural implementation of pi-agents/hooks protocol 1; no dependency. */
export function createAgentHooks(
  /** Undefined disables every tier, including session overrides. */
  loadDefaults: () => ServiceTierConfigSnapshot | undefined,
) {
  // Agents whose account can't pay for fast mode. Their snapshots never change,
  // so remember them for as long as this extension stays loaded.
  const fastModeRefused = new Set<string>();
  return {
    namespace: "pi-service-tier",
    onAgentCreate(ctx: { parent: { branch: readonly SessionEntry[] } }) {
      const defaults = loadDefaults();
      return {
        version: 1,
        settings: defaults
          ? mergeServiceTierSettings(
              defaults,
              restoreServiceTierOverrides(ctx.parent.branch),
            )
          : {},
      };
    },
    onAgentRequest(
      ctx: AgentIdentity & { state: unknown; model: ServiceTierModel },
      payload: unknown,
    ) {
      if (ctx.state === undefined) return undefined;
      const settings = readSettings(ctx.state);
      return applyServiceTierToPayload(
        payload,
        settings.anthropic === "fast" && fastModeRefused.has(agentKey(ctx))
          ? { ...settings, anthropic: "" }
          : settings,
        ctx.model,
      );
    },
    /** Runs before a retry's backoff ends; pi-agents 0.47.0 or later. */
    onAgentResponse(
      ctx: AgentIdentity,
      message: { readonly stopReason?: unknown; readonly errorMessage?: unknown },
    ) {
      if (isFastModeRefusal(message)) fastModeRefused.add(agentKey(ctx));
    },
  };
}

/**
 * Stored settings are authoritative; never merge today's defaults on resume.
 * Snapshots never change, so read every version 1 snapshot, also one a newer
 * version wrote: providers and tiers this version doesn't know apply nothing.
 */
function readSettings(state: unknown): ServiceTierSettings {
  if (!isRecord(state) || state.version !== 1 || !isRecord(state.settings)) {
    throw new Error("Unsupported or invalid pi-service-tier agent state");
  }
  const settings: Partial<Record<ServiceTierProvider, ServiceTierSelection>> = {};
  for (const [provider, value] of Object.entries(state.settings)) {
    if (typeof value !== "string") {
      throw new Error("Invalid service tier in pi-service-tier agent state");
    }
    if (!isServiceTierProvider(provider)) continue;
    // An empty value explicitly disables injection and must survive too.
    if (value === "" || isServiceTierName(provider, value)) {
      settings[provider] = value;
    }
  }
  return settings;
}

export function registerAgentHooks(
  events: ExtensionAPI["events"],
  loadDefaults: () => ServiceTierConfigSnapshot | undefined,
): void {
  const hooks = createAgentHooks(loadDefaults);
  events.on("pi-agents:hooks:discover", (request) => {
    if (!isRecord(request) || request.protocol !== 1 || typeof request.register !== "function") {
      return;
    }
    request.register(hooks);
  });
}
