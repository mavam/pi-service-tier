import {
  getSettingsListTheme,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  SettingsList,
  Text,
  type SettingItem,
} from "@earendil-works/pi-tui";
import {
  DEFAULT_SERVICE_TIER_CONFIG,
  SERVICE_TIER_PROVIDER_DEFINITIONS,
  applyServiceTierToPayload,
  isFastModeRefusal,
  isServiceTierProvider,
  resolveEffectiveServiceTier,
  setProviderServiceTier,
  toggleServiceTierSpeed,
  type ServiceTierSelection,
  type ServiceTierSettings,
  type ServiceTierConfigSnapshot,
  type ServiceTierName,
} from "./domain.ts";
import {
  getServiceTierConfigPath,
  loadServiceTierConfig,
  parseServiceTierFlag,
  writeServiceTierConfigSnapshot,
} from "./config.ts";
import { createServiceTierSections } from "./settings.ts";
import {
  SERVICE_TIER_SESSION_ENTRY,
  mergeServiceTierSettings,
  restoreServiceTierOverrides,
  type ServiceTierSessionState,
  type SessionServiceTierOverrides,
} from "./session-state.ts";

import { registerAgentHooks } from "./agent-hooks.ts";

export const SERVICE_TIER_WIDGET_ID = "pi-service-tier.service-tier";

const FANCY_FOOTER_PROTOCOL = 1;
const FANCY_FOOTER_WIDGET_EVENT = "pi-fancy-footer:widget";
const FANCY_FOOTER_READY_EVENT = "pi-fancy-footer:ready";

function warnOnce(message: string, lastWarning: string): string {
  if (message !== lastWarning) console.warn(`pi-service-tier: ${message}`);
  return message;
}

function formatModel(model: ExtensionContext["model"]): string {
  if (!model) return "the current model";
  return `${model.provider}/${model.id}`;
}

function formatServiceTier(serviceTier: ServiceTierSelection): string {
  if (!serviceTier) return "";
  return serviceTier === "ultrafast" ? "⚡⚡" : "⚡";
}

function setFooterStatus(ctx: ExtensionContext, tier: ServiceTierSelection): void {
  if (ctx.mode === "tui") {
    ctx.ui.setStatus(SERVICE_TIER_WIDGET_ID, formatServiceTier(tier) || undefined);
  }
}

/** Tell the user, also in print mode, where notifications go nowhere. */
function report(ctx: ExtensionContext, message: string, type: "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else console.warn(`pi-service-tier: ${message}`);
}

function notifyConfigWriteError(ctx: ExtensionCommandContext, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  ctx.ui.notify(`Failed to save service tier config: ${message}`, "error");
}

function createServiceTierSettingItems(
  config: ServiceTierConfigSnapshot,
  model: ExtensionContext["model"],
): SettingItem[] {
  return createServiceTierSections(config, model).flatMap((section) =>
    section.items.map((item) => ({
      id: item.id,
      label: section.id === "current" ? `Current: ${item.label}` : item.label,
      description: item.description,
      currentValue: item.currentValue,
      values: [...item.values],
    })),
  );
}

export default function (pi: ExtensionAPI) {
  let currentServiceTier: ServiceTierSelection = "";
  let lastConfigWarning = "";
  let sessionOverrides: SessionServiceTierOverrides = {};

  const publishFancyFooterWidget = (): void => {
    pi.events.emit(FANCY_FOOTER_WIDGET_EVENT, {
      protocol: FANCY_FOOTER_PROTOCOL,
      type: "upsert",
      widget: {
        id: SERVICE_TIER_WIDGET_ID,
        label: "Service tier",
        description: "Shows two bolts for ultrafast or one for another active tier.",
        content: { type: "text", text: formatServiceTier(currentServiceTier) },
        icon: false,
        layout: {
          row: 1,
          position: 8,
          align: "right",
          fill: "none",
        },
      },
    });
  };

  const stopFancyFooterReady = pi.events.on(
    FANCY_FOOTER_READY_EVENT,
    (message) => {
      if (
        typeof message !== "object" ||
        message === null ||
        !("protocol" in message) ||
        message.protocol !== FANCY_FOOTER_PROTOCOL
      ) {
        return;
      }
      publishFancyFooterWidget();
    },
  );

  // Covers the case where the footer installed its listener first. The ready
  // handler above covers the opposite load order.
  publishFancyFooterWidget();

  const loadConfigOrDefault = (): ServiceTierConfigSnapshot => {
    try {
      const config = loadServiceTierConfig();
      lastConfigWarning = "";
      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastConfigWarning = warnOnce(message, lastConfigWarning);
      return { ...DEFAULT_SERVICE_TIER_CONFIG };
    }
  };

  pi.registerFlag("service-tier", {
    type: "string",
    description:
      "Replace global service tier defaults for this process: off, or provider:tier pairs such as openai-codex:priority,anthropic:standard.",
  });

  type ProcessDefaultsFlag =
    | { active: false }
    | { active: true; config: ServiceTierConfigSnapshot }
    | { active: true; error: string };

  // Flag values arrive after extension loading; resolve once on first use.
  let processFlag: ProcessDefaultsFlag | undefined;
  let flagWarned = false;
  const getProcessFlag = (): ProcessDefaultsFlag => {
    if (processFlag) return processFlag;
    const value = pi.getFlag("service-tier");
    if (typeof value !== "string") {
      processFlag = { active: false };
      return processFlag;
    }
    try {
      processFlag = { active: true, config: parseServiceTierFlag(value) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      processFlag = { active: true, error: message };
    }
    return processFlag;
  };

  const warnInvalidFlagOnce = (message: string): void => {
    if (flagWarned) return;
    console.warn(`pi-service-tier: ${message}`);
    flagWarned = true;
  };

  /**
   * Process defaults: `--service-tier` when set, otherwise `service-tier.json`.
   * Undefined when the flag is invalid, which disables session overrides too.
   */
  const loadProcessDefaults = (): ServiceTierConfigSnapshot | undefined => {
    const flag = getProcessFlag();
    if (!flag.active) return loadConfigOrDefault();
    if ("error" in flag) {
      warnInvalidFlagOnce(flag.error);
      return undefined;
    }
    return flag.config;
  };

  // Register during loading, before either extension starts its session.
  registerAgentHooks(pi.events, loadProcessDefaults);

  const loadConfigForCommand = (
    ctx: ExtensionCommandContext,
  ): ServiceTierConfigSnapshot | undefined => {
    try {
      const config = loadServiceTierConfig();
      lastConfigWarning = "";
      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastConfigWarning = warnOnce(message, lastConfigWarning);
      ctx.ui.notify(`Invalid service tier config: ${message}`, "error");
      return undefined;
    }
  };

  const loadDefaultsForToggle = (
    ctx: ExtensionCommandContext,
  ): ServiceTierConfigSnapshot | undefined => {
    const flag = getProcessFlag();
    if (!flag.active) return loadConfigForCommand(ctx);
    if ("error" in flag) {
      warnInvalidFlagOnce(flag.error);
      ctx.ui.notify(`Invalid service tier flag: ${flag.error}`, "error");
      return undefined;
    }
    return flag.config;
  };

  const effectiveSettings = (
    defaults = loadProcessDefaults(),
  ): ServiceTierSettings =>
    defaults ? mergeServiceTierSettings(defaults, sessionOverrides) : {};

  const refreshServiceTier = (
    ctx: ExtensionContext,
    config = effectiveSettings(),
    forceRefresh = false,
  ): ServiceTierSelection => {
    const nextServiceTier = resolveEffectiveServiceTier(config, ctx.model);
    if (currentServiceTier === nextServiceTier && !forceRefresh) {
      return currentServiceTier;
    }

    currentServiceTier = nextServiceTier;
    setFooterStatus(ctx, currentServiceTier);
    publishFancyFooterWidget();
    return currentServiceTier;
  };

  const writeAndRefresh = (
    ctx: ExtensionCommandContext,
    config: ServiceTierConfigSnapshot,
  ): boolean => {
    try {
      writeServiceTierConfigSnapshot(config);
      const defaults = getProcessFlag().active ? loadProcessDefaults() : config;
      refreshServiceTier(ctx, effectiveSettings(defaults), true);
      return true;
    } catch (error) {
      notifyConfigWriteError(ctx, error);
      return false;
    }
  };

  for (const speed of ["fast", "ultrafast"] as const) {
    pi.registerCommand(speed, {
      description: `Toggle ${speed} service tier for the current provider in this session.`,
      handler: async (_args, ctx) => {
        const defaults = loadDefaultsForToggle(ctx);
        if (!defaults) return;

        const result = toggleServiceTierSpeed(effectiveSettings(defaults), ctx.model, speed);
        if (!result) {
          const label = speed === "ultrafast" ? "Ultrafast mode" : "Fast mode";
          ctx.ui.notify(
            `${label} is not supported for ${formatModel(ctx.model)}.`,
            "warning",
          );
          return;
        }

        const state: ServiceTierSessionState = {
          version: 1,
          overrides: { ...sessionOverrides, [result.provider]: result.serviceTier },
        };
        try {
          pi.appendEntry(SERVICE_TIER_SESSION_ENTRY, state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Failed to save session service tier: ${message}`, "error");
          return;
        }
        sessionOverrides = state.overrides;
        refreshServiceTier(ctx, effectiveSettings(defaults), true);

        const providerLabel =
          SERVICE_TIER_PROVIDER_DEFINITIONS[result.provider].label;
        ctx.ui.notify(
          `${providerLabel} service tier for this session: ${result.serviceTier || "off"}`,
          "info",
        );
      },
    });
  }

  pi.registerCommand("service-tier", {
    description: "Configure global provider service tier defaults.",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/service-tier requires interactive UI mode", "warning");
        return;
      }

      const config = loadConfigForCommand(ctx);
      if (!config) return;

      const subtitle = getProcessFlag().active
        ? `${getServiceTierConfigPath()}\n--service-tier replaces global defaults in this process.\nSession /fast and /ultrafast overrides take precedence.`
        : `${getServiceTierConfigPath()}\nSession /fast and /ultrafast overrides take precedence.`;

      await ctx.ui.custom((tui, theme, _keybindings, done) => {
        let currentConfig = config;
        const items = createServiceTierSettingItems(currentConfig, ctx.model);
        const container = new Container();
        container.addChild(
          new Text(
            `${theme.fg("accent", theme.bold("Global service tier defaults"))}\n${theme.fg(
              "dim",
              subtitle,
            )}`,
            0,
            0,
          ),
        );

        let settingsList: SettingsList;
        settingsList = new SettingsList(
          items,
          Math.min(items.length, 12),
          getSettingsListTheme(),
          (id, newValue) => {
            if (!isServiceTierProvider(id)) return;

            const previousValue = currentConfig[id] ?? "off";
            const nextConfig = setProviderServiceTier(
              currentConfig,
              id,
              newValue === "off" ? "" : (newValue as ServiceTierName),
            );
            if (!writeAndRefresh(ctx, nextConfig)) {
              settingsList.updateValue(id, previousValue);
              return;
            }

            currentConfig = nextConfig;
          },
          () => done(undefined),
        );
        container.addChild(settingsList);

        return {
          render: (width: number) => container.render(width),
          invalidate: () => container.invalidate(),
          handleInput(data: string) {
            settingsList.handleInput(data);
            tui.requestRender();
          },
        };
      });
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionOverrides = restoreServiceTierOverrides(ctx.sessionManager.getBranch());
    refreshServiceTier(ctx, effectiveSettings(), true);
  });

  pi.on("session_tree", async (_event, ctx) => {
    sessionOverrides = restoreServiceTierOverrides(ctx.sessionManager.getBranch());
    refreshServiceTier(ctx, effectiveSettings(), true);
  });

  pi.on("model_select", async (_event, ctx) => {
    refreshServiceTier(ctx);
  });

  // The model can change while a request is pending, so remember what it asked for.
  let requestedFastMode = false;

  pi.on("before_provider_request", async (event, ctx) => {
    const config = effectiveSettings();
    requestedFastMode = refreshServiceTier(ctx, config) === "fast";
    return applyServiceTierToPayload(event.payload, config, ctx.model);
  });

  // Pi awaits this before it retries the prompt, which builds a new request.
  // Retries within the provider (`retry.provider.maxRetries`) resend the old one.
  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant" || !isFastModeRefusal(event.message)) return;
    if (!requestedFastMode || effectiveSettings().anthropic !== "fast") return;

    // Turn it off even if saving fails; otherwise every retry is refused too.
    sessionOverrides = { ...sessionOverrides, anthropic: "" };
    try {
      const state: ServiceTierSessionState = { version: 1, overrides: sessionOverrides };
      pi.appendEntry(SERVICE_TIER_SESSION_ENTRY, state);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report(ctx, `Failed to save session service tier: ${message}`, "error");
    }
    refreshServiceTier(ctx, effectiveSettings(), true);
    report(
      ctx,
      "Fast mode is off for this session because Anthropic requires usage credits for it. Check your usage credits or ask your administrator, then run /fast again.",
      "warning",
    );
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    currentServiceTier = "";
    setFooterStatus(ctx, currentServiceTier);
    stopFancyFooterReady();
    pi.events.emit(FANCY_FOOTER_WIDGET_EVENT, {
      protocol: FANCY_FOOTER_PROTOCOL,
      type: "remove",
      id: SERVICE_TIER_WIDGET_ID,
    });
  });
}
