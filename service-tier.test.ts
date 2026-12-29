import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as streamGoogle } from "@earendil-works/pi-ai/api/google-generative-ai";
import { stream as streamVertex } from "@earendil-works/pi-ai/api/google-vertex";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";

import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  initTheme,
  parseArgs,
  SessionManager,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import serviceTierExtension from "./service-tier.ts";
import type { createAgentHooks } from "./agent-hooks.ts";
import { SERVICE_TIER_SESSION_ENTRY } from "./session-state.ts";
import {
  DEFAULT_SERVICE_TIER_CONFIG,
  applyServiceTierToPayload,
  isFastModeRefusal,
  modelSupportsServiceTier,
  resolveEffectiveServiceTier,
  toggleServiceTierSpeed,
  type ServiceTierSpeed,
} from "./domain.ts";
import {
  SERVICE_TIER_CONFIG_FILE,
  getServiceTierConfigPath,
  loadServiceTierConfig,
  parseServiceTierConfigValue,
  parseServiceTierFlag,
  writeServiceTierConfigSnapshot,
} from "./config.ts";
import { createServiceTierSections } from "./settings.ts";

interface CapturedNotification {
  message: string;
  type?: "info" | "warning" | "error";
}

async function withAgentDir<T>(
  fn: (dir: string) => T | Promise<T>,
): Promise<T> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "pi-service-tier-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
}

function setupExtension(
  sessionManager = SessionManager.inMemory(),
  flags: Record<string, string> = {},
): {
  sessionManager: SessionManager;
  commands: Map<string, RegisteredCommand>;
  emitExtensionEvent: (event: string, payload: unknown) => void;
  emitPiEvent: (event: string, payload: unknown, ctx: ExtensionContext) => Promise<unknown[]>;
  extensionEvents: Array<{ event: string; payload: unknown }>;
  statuses: Map<string, string>;
  notifications: CapturedNotification[];
  context: (model: ExtensionContext["model"]) => ExtensionCommandContext;
} {
  const commands = new Map<string, RegisteredCommand>();
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const eventHandlers = new Map<string, ((payload: unknown) => void)[]>();
  const extensionEvents: Array<{ event: string; payload: unknown }> = [];
  const statuses = new Map<string, string>();
  const notifications: CapturedNotification[] = [];

  serviceTierExtension({
    appendEntry(customType: string, data: unknown) {
      sessionManager.appendCustomEntry(customType, data);
    },
    registerCommand(name: string, options: RegisteredCommand) {
      commands.set(name, options);
    },
    registerFlag() {},
    getFlag(name: string) {
      return flags[name];
    },
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const entries = handlers.get(event) ?? [];
      entries.push(handler as (event: unknown, ctx: ExtensionContext) => unknown);
      handlers.set(event, entries);
    },
    events: {
      on(event: string, handler: (payload: unknown) => void) {
        const entries = eventHandlers.get(event) ?? [];
        const typedHandler = handler as (payload: unknown) => void;
        entries.push(typedHandler);
        eventHandlers.set(event, entries);
        return () => {
          const index = entries.indexOf(typedHandler);
          if (index >= 0) entries.splice(index, 1);
        };
      },
      emit(event: string, payload: unknown) {
        extensionEvents.push({ event, payload });
        for (const handler of eventHandlers.get(event) ?? []) handler(payload);
      },
    },
  } as unknown as ExtensionAPI);

  return {
    sessionManager,
    commands,
    emitExtensionEvent(event, payload) {
      for (const handler of eventHandlers.get(event) ?? []) handler(payload);
    },
    async emitPiEvent(event, payload, ctx) {
      const results = [];
      for (const handler of handlers.get(event) ?? []) {
        results.push(await handler(payload, ctx));
      }
      return results;
    },
    extensionEvents,
    statuses,
    notifications,
    context(model) {
      return {
        cwd: process.cwd(),
        mode: "tui",
        hasUI: true,
        model,
        sessionManager,
        ui: {
          setStatus(key: string, text: string | undefined) {
            if (text === undefined) statuses.delete(key);
            else statuses.set(key, text);
          },
          notify(message: string, type?: CapturedNotification["type"]) {
            notifications.push({ message, type });
          },
          custom: async () => undefined,
        },
      } as unknown as ExtensionCommandContext;
    },
  };
}

test("parseServiceTierConfigValue accepts current provider keys and tiers", () => {
  assert.deepEqual(parseServiceTierConfigValue("config", undefined), {
    ...DEFAULT_SERVICE_TIER_CONFIG,
  });
  assert.deepEqual(parseServiceTierConfigValue("config", {}), {});
  assert.deepEqual(
    parseServiceTierConfigValue("config", {
      openai: "priority",
      "openai-codex": "flex",
      anthropic: "priority",
      google: "priority",
      "google-vertex": "flex",
    }),
    {
      openai: "priority",
      "openai-codex": "flex",
      anthropic: "priority",
      google: "priority",
      "google-vertex": "flex",
    },
  );
  assert.deepEqual(
    parseServiceTierConfigValue("config", {
      anthropic: "standard",
    }),
    { anthropic: "standard" },
  );
  assert.deepEqual(parseServiceTierConfigValue("config", {
    openai: "ultrafast", "openai-codex": "ultrafast",
  }), {
    openai: "ultrafast", "openai-codex": "ultrafast",
  });
});

test("parseServiceTierConfigValue rejects unknown settings and invalid tiers", () => {
  assert.throws(
    () => parseServiceTierConfigValue("config", { serviceTier: "priority" }),
    /unknown setting "serviceTier"/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { anthropic: "batch" }),
    /Invalid config:/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { anthropic: "auto" }),
    /Invalid config:/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { anthropic: "standard_only" }),
    /Invalid config:/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { openai: "auto" }),
    /Invalid config:/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { openai: "default" }),
    /Invalid config:/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { openai: "" }),
    /Invalid config:/,
  );
  assert.throws(
    () => parseServiceTierConfigValue("config", { google: "standard" }),
    /Invalid config:/,
  );
  for (const provider of ["anthropic", "google", "google-vertex"]) {
    assert.throws(
      () => parseServiceTierConfigValue("config", { [provider]: "ultrafast" }),
      /Invalid config:/,
    );
  }
  assert.throws(
    () => parseServiceTierConfigValue("config", ["not", "an", "object"]),
    /Invalid config:/,
  );
});

test("loadServiceTierConfig reads and writes service-tier.json", () =>
  withAgentDir((dir) => {
    const configPath = join(dir, SERVICE_TIER_CONFIG_FILE);
    writeFileSync(
      configPath,
      JSON.stringify({ openai: "priority", anthropic: "priority", google: "flex" }),
    );

    assert.equal(getServiceTierConfigPath(dir), configPath);
    assert.deepEqual(loadServiceTierConfig(configPath), {
      openai: "priority",
      anthropic: "priority",
      google: "flex",
    });

    writeServiceTierConfigSnapshot(
      { "openai-codex": "priority", "google-vertex": "flex" },
      configPath,
    );
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      "openai-codex": "priority",
      "google-vertex": "flex",
    });
  }));

test("resolveEffectiveServiceTier only enables matching built-in providers", () => {
  const config = {
    openai: "priority",
    "openai-codex": "ultrafast",
    anthropic: "priority",
    google: "priority",
    "google-vertex": "flex",
  } as const;

  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "openai",
      api: "openai-responses",
    }),
    "priority",
  );
  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "openai-codex",
      api: "openai-codex-responses",
    }),
    "ultrafast",
  );
  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "anthropic",
      api: "anthropic-messages",
    }),
    "priority",
  );
  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "google",
      api: "google-generative-ai",
    }),
    "priority",
  );
  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "google-vertex",
      api: "google-vertex",
      id: "gemini-3.8-flash",
    }),
    "flex",
  );
  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "openai",
      api: "openai-completions",
    }),
    "",
  );
  assert.equal(
    resolveEffectiveServiceTier(config, {
      provider: "openrouter",
      api: "openai-responses",
    }),
    "",
  );

  assert.equal(
    modelSupportsServiceTier({ provider: "openai", api: "openai-responses" }),
    true,
  );
  assert.equal(
    modelSupportsServiceTier({ provider: "openai", api: "anthropic-messages" }),
    false,
  );
  assert.equal(
    modelSupportsServiceTier({
      provider: "google",
      api: "google-generative-ai",
    }),
    true,
  );
});

test("account aliases on a provider's official endpoint share its service tier", () => {
  const config = {
    openai: "priority",
    "openai-codex": "ultrafast",
    anthropic: "priority",
    google: "priority",
    "google-vertex": "flex",
  } as const;

  for (const [provider, api, baseUrl, expected, id] of [
    ["openai-2", "openai-responses", "https://api.openai.com/v1", "priority"],
    ["openai-codex-2", "openai-codex-responses", "https://chatgpt.com/backend-api", "ultrafast"],
    ["anthropic-2", "anthropic-messages", "https://api.anthropic.com", "priority"],
    ["google-2", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta", "priority"],
    // Pi's built-in Vertex models keep the {location} template literally.
    ["google-vertex-2", "google-vertex", "https://{location}-aiplatform.googleapis.com", "flex", "gemini-3.8-flash"],
  ] as const) {
    assert.equal(resolveEffectiveServiceTier(config, { provider, api, baseUrl, id }), expected);
  }

  assert.deepEqual(
    toggleServiceTierSpeed({ anthropic: "fast" }, {
      provider: "anthropic-2",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      id: "claude-opus-5-5",
    }),
    { provider: "anthropic", serviceTier: "", enabled: false },
  );

  // Only the exact built-in API and base URL count; proxies, alternate
  // spellings, other APIs on the same host, and missing base URLs get no tier.
  for (const model of [
    { provider: "anthropic-2", api: "anthropic-messages", baseUrl: "https://api.anthropic.com/" },
    { provider: "anthropic-proxy", api: "anthropic-messages", baseUrl: "https://proxy.example.com" },
    { provider: "openai-2", api: "openai-completions", baseUrl: "https://api.openai.com/v1" },
    { provider: "anthropic-2", api: "anthropic-messages" },
  ]) {
    assert.equal(resolveEffectiveServiceTier(config, model), "");
    assert.equal(modelSupportsServiceTier(model), false);
  }
});

test("applyServiceTierToPayload injects provider-specific service tier values", () => {
  const config = {
    openai: "priority",
    "openai-codex": "priority",
    anthropic: "priority",
    google: "priority",
    "google-vertex": "flex",
  } as const;

  for (const [provider, api] of [
    ["openai", "openai-responses"],
    ["openai-codex", "openai-codex-responses"],
  ] as const) {
    assert.deepEqual(
      applyServiceTierToPayload(
        { model: "model-a", stream: true },
        { [provider]: "ultrafast" },
        { provider, api, id: "model-a" },
      ),
      { model: "model-a", stream: true, service_tier: "ultrafast" },
    );
  }

  assert.deepEqual(
    applyServiceTierToPayload(
      { model: "gpt-5.5", stream: true },
      config,
      { provider: "openai", api: "openai-responses" },
    ),
    { model: "gpt-5.5", stream: true, service_tier: "priority" },
  );
  assert.deepEqual(
    applyServiceTierToPayload(
      { model: "gpt-5.5-codex" },
      config,
      { provider: "openai-codex", api: "openai-codex-responses" },
    ),
    { model: "gpt-5.5-codex", service_tier: "priority" },
  );
  assert.deepEqual(
    applyServiceTierToPayload(
      { model: "claude-sonnet-4-5" },
      config,
      { provider: "anthropic", api: "anthropic-messages" },
    ),
    { model: "claude-sonnet-4-5", service_tier: "auto" },
  );
  assert.deepEqual(
    applyServiceTierToPayload(
      { model: "claude-sonnet-4-5" },
      { anthropic: "standard" },
      { provider: "anthropic", api: "anthropic-messages" },
    ),
    { model: "claude-sonnet-4-5", service_tier: "standard_only" },
  );
  assert.deepEqual(
    applyServiceTierToPayload(
      { model: "gemini-3-pro", config: { temperature: 0.2 } },
      config,
      { provider: "google", api: "google-generative-ai" },
    ),
    {
      model: "gemini-3-pro",
      config: { temperature: 0.2, serviceTier: "priority" },
    },
  );
  assert.deepEqual(
    applyServiceTierToPayload(
      { model: "gemini-3-pro" },
      config,
      { provider: "google-vertex", api: "google-vertex", id: "gemini-3-pro" },
    ),
    {
      model: "gemini-3-pro",
      config: {
        httpOptions: {
          headers: { "X-Vertex-AI-LLM-Shared-Request-Type": "flex" },
        },
      },
    },
  );
  const vertexPayload = {
    model: "gemini-4-neon",
    config: {
      temperature: 0.2,
      serviceTier: "flex",
      httpOptions: {
        timeout: 60_000,
        headers: {
          "X-Custom": "1",
          "x-vertex-ai-llm-shared-request-type": "flex",
        },
      },
    },
  };
  assert.deepEqual(
    applyServiceTierToPayload(
      vertexPayload,
      { "google-vertex": "priority" },
      { provider: "google-vertex", api: "google-vertex" },
    ),
    {
      model: "gemini-4-neon",
      config: {
        temperature: 0.2,
        httpOptions: {
          timeout: 60_000,
          headers: {
            "X-Custom": "1",
            "X-Vertex-AI-LLM-Shared-Request-Type": "priority",
          },
        },
      },
    },
  );
  assert.deepEqual(vertexPayload.config.httpOptions.headers, {
    "X-Custom": "1",
    "x-vertex-ai-llm-shared-request-type": "flex",
  });
  assert.equal(vertexPayload.config.serviceTier, "flex");
  assert.equal(
    applyServiceTierToPayload(
      { model: "gpt-5.5" },
      {},
      { provider: "openai", api: "openai-responses" },
    ),
    undefined,
  );
  assert.equal(
    applyServiceTierToPayload(
      { model: "gpt-5.5" },
      config,
      { provider: "openrouter", api: "openai-responses" },
    ),
    undefined,
  );
  assert.equal(
    applyServiceTierToPayload(
      ["not", "a", "payload"],
      config,
      { provider: "openai", api: "openai-responses" },
    ),
    undefined,
  );
});

test("toggleServiceTierSpeed maps providers to fast and off", () => {
  assert.deepEqual(
    toggleServiceTierSpeed({}, { provider: "openai", api: "openai-responses" }),
    {
      provider: "openai",
      serviceTier: "priority",
      enabled: true,
    },
  );
  assert.deepEqual(
    toggleServiceTierSpeed(
      { openai: "priority" },
      { provider: "openai", api: "openai-responses" },
    ),
    {
      provider: "openai",
      serviceTier: "",
      enabled: false,
    },
  );
  assert.deepEqual(
    toggleServiceTierSpeed(
      {},
      { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5-5" },
    ),
    {
      provider: "anthropic",
      serviceTier: "fast",
      enabled: true,
    },
  );
  assert.deepEqual(
    toggleServiceTierSpeed(
      {},
      { provider: "google", api: "google-generative-ai" },
    ),
    {
      provider: "google",
      serviceTier: "priority",
      enabled: true,
    },
  );
  assert.equal(
    toggleServiceTierSpeed({}, { provider: "openrouter", api: "openai-responses" }),
    undefined,
  );
});

test("createServiceTierSections puts the current model first with provider-specific options", () => {
  const sections = createServiceTierSections(
    { openai: "priority", anthropic: "priority", google: "flex" },
    {
      provider: "anthropic",
      api: "anthropic-messages",
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
    },
  );

  assert.equal(sections[0]?.id, "current");
  assert.equal(sections[0]?.items[0]?.id, "anthropic");
  assert.equal(sections[0]?.items[0]?.currentValue, "priority");
  assert.deepEqual(sections[0]?.items[0]?.values, [
    "off",
    "fast",
    "priority",
    "standard",
  ]);
  assert.equal(sections[1]?.id, "providers");
  assert.deepEqual(
    sections[1]?.items.find((item) => item.id === "openai")?.values,
    ["off", "flex", "priority", "ultrafast"],
  );
  assert.deepEqual(
    sections[1]?.items.find((item) => item.id === "openai-codex")?.values,
    ["off", "priority", "ultrafast"],
  );
  assert.deepEqual(
    sections[1]?.items.find((item) => item.id === "google")?.values,
    ["off", "flex", "priority"],
  );
  assert.equal(
    sections[1]?.items.find((item) => item.id === "google")?.currentValue,
    "flex",
  );
});

for (const { provider, api, tier, footer } of [
  { provider: "anthropic", api: "anthropic-messages", tier: "priority", footer: "⚡" },
  { provider: "openai-codex", api: "openai-codex-responses", tier: "ultrafast", footer: "⚡⚡" },
] as const) {
  test(`fancy footer receives a complete snapshot for ${tier}`, async () =>
    withAgentDir(async (dir) => {
      writeFileSync(
        join(dir, SERVICE_TIER_CONFIG_FILE),
        JSON.stringify({ [provider]: tier }),
      );

      const { extensionEvents, emitPiEvent, context } = setupExtension();
      await emitPiEvent(
        "session_start",
        { type: "session_start" },
        context({
          provider,
          api,
          id: "model-a",
        } as ExtensionContext["model"]),
      );

      assert.deepEqual(extensionEvents.at(-1), {
        event: "pi-fancy-footer:widget",
        payload: {
          protocol: 1,
          type: "upsert",
          widget: {
            id: "pi-service-tier.service-tier",
            label: "Service tier",
            description: "Shows two bolts for ultrafast or one for another active tier.",
            content: { type: "text", text: footer },
            icon: false,
            layout: {
              row: 1,
              position: 8,
              align: "right",
              fill: "none",
            },
          },
        },
      });
    }));
}

test("fancy footer keeps an inactive widget configurable with empty text", async () =>
  withAgentDir(async (dir) => {
    writeFileSync(
      join(dir, SERVICE_TIER_CONFIG_FILE),
      JSON.stringify({}),
    );

    const { extensionEvents, emitPiEvent, context } = setupExtension();
    await emitPiEvent(
      "session_start",
      { type: "session_start" },
      context({
        provider: "openai",
        api: "openai-responses",
        id: "gpt-5.5",
      } as ExtensionContext["model"]),
    );

    const message = extensionEvents.at(-1) as {
      event: string;
      payload: { widget: { content: { text: string } } };
    };
    assert.equal(message.event, "pi-fancy-footer:widget");
    assert.equal(message.payload.widget.content.text, "");
  }));

test("fancy footer snapshots republish on ready and are removed on shutdown", async () =>
  withAgentDir(async () => {
    const {
      emitExtensionEvent,
      emitPiEvent,
      extensionEvents,
      context,
    } = setupExtension();
    const initialCount = extensionEvents.length;

    emitExtensionEvent("pi-fancy-footer:ready", {
      protocol: 2,
      version: "2.0.0",
    });
    assert.equal(extensionEvents.length, initialCount);

    emitExtensionEvent("pi-fancy-footer:ready", {
      protocol: 1,
      version: "2.0.0",
    });
    assert.equal(extensionEvents.length, initialCount + 1);
    assert.equal(extensionEvents.at(-1)?.event, "pi-fancy-footer:widget");

    await emitPiEvent("session_shutdown", {}, context(undefined));
    assert.deepEqual(extensionEvents.at(-1), {
      event: "pi-fancy-footer:widget",
      payload: {
        protocol: 1,
        type: "remove",
        id: "pi-service-tier.service-tier",
      },
    });
  }));

const codexModel = {
  provider: "openai-codex",
  api: "openai-codex-responses",
  id: "gpt-5.5-codex",
} as ExtensionContext["model"];
const anthropicModel = {
  provider: "anthropic",
  api: "anthropic-messages",
  id: "claude-opus-5-5",
} as ExtensionContext["model"];

const SPEED_CASES = [
  { speed: "fast", tier: "priority", footer: "⚡" },
  { speed: "ultrafast", tier: "ultrafast", footer: "⚡⚡" },
] as const;

type Harness = ReturnType<typeof setupExtension>;

async function toggle(
  harness: Harness,
  model = codexModel,
  speed: ServiceTierSpeed = "fast",
) {
  const command = harness.commands.get(speed);
  assert.ok(command, `Missing /${speed} command`);
  await command.handler("", harness.context(model));
}

async function request(harness: Harness, model = codexModel) {
  const payload = { model: model?.id };
  const results = await harness.emitPiEvent(
    "before_provider_request", { payload }, harness.context(model),
  );
  return results.at(-1) ?? payload;
}

function footerText(harness: Harness): string {
  const last = harness.extensionEvents.at(-1)!.payload as {
    widget: { content: { text: string } };
  };
  return last.widget.content.text;
}

test("Pi's footer follows the active tier and clears it on shutdown", async () =>
  withAgentDir(async () => {
    const harness = setupExtension(undefined, { "service-tier": "openai-codex:priority" });
    const { context, emitPiEvent, statuses } = harness;
    const ctx = context(codexModel);
    await emitPiEvent("session_start", {}, ctx);
    assert.deepEqual([...statuses.values()], ["⚡"]);

    await toggle(harness, codexModel, "ultrafast");
    assert.deepEqual([...statuses.values()], ["⚡⚡"]);
    await emitPiEvent("model_select", {}, context(undefined));
    assert.equal(statuses.size, 0);
    await emitPiEvent("model_select", {}, ctx);
    assert.deepEqual([...statuses.values()], ["⚡⚡"]);

    await toggle(harness);
    assert.deepEqual([...statuses.values()], ["⚡"]);
    await toggle(harness);
    assert.equal(statuses.size, 0);

    await toggle(harness);
    await emitPiEvent("session_shutdown", {}, ctx);
    assert.equal(statuses.size, 0);
  }));

test("the footer indicator does not send RPC status updates", async () =>
  withAgentDir(async () => {
    const { context, emitPiEvent } = setupExtension(undefined, { "service-tier": "openai-codex:priority" });
    const ctx = context(codexModel);
    ctx.mode = "rpc";
    ctx.ui.setStatus = () => assert.fail("unexpected RPC status");
    await emitPiEvent("session_start", {}, ctx);
    await emitPiEvent("session_shutdown", {}, ctx);
  }));

for (const [provider, api] of [
  ["openai", "openai-responses"],
  ["openai-codex", "openai-codex-responses"],
] as const) {
  test(`/ultrafast switches ${provider} session speed without changing defaults`, async () =>
    withAgentDir(async (dir) => {
      const model = { provider, api, id: "gpt-6-astra" } as ExtensionContext["model"];
      const first = setupExtension();
      const second = setupExtension();
      const transitions: { payload: unknown; footer: string }[] = [];
      for (const speed of ["ultrafast", "fast", "ultrafast", "ultrafast"] as const) {
        await toggle(first, model, speed);
        transitions.push({ payload: await request(first, model), footer: footerText(first) });
      }
      const entry = first.sessionManager.getLeafEntry();
      assert.deepEqual({
        transitions,
        otherSession: await request(second, model),
        globalFileExists: existsSync(join(dir, SERVICE_TIER_CONFIG_FILE)),
        snapshot: entry?.type === "custom"
          ? { customType: entry.customType, data: entry.data }
          : undefined,
      }, {
        transitions: [
          { payload: { model: "gpt-6-astra", service_tier: "ultrafast" }, footer: "⚡⚡" },
          { payload: { model: "gpt-6-astra", service_tier: "priority" }, footer: "⚡" },
          { payload: { model: "gpt-6-astra", service_tier: "ultrafast" }, footer: "⚡⚡" },
          { payload: { model: "gpt-6-astra" }, footer: "" },
        ],
        otherSession: { model: "gpt-6-astra" },
        globalFileExists: false,
        snapshot: {
          customType: SERVICE_TIER_SESSION_ENTRY,
          data: { version: 1, overrides: { [provider]: "" } },
        },
      });
    }));
}

for (const { speed, tier, footer } of SPEED_CASES) {
  const model = codexModel;
  test(`/${speed} isolates sessions and providers without creating a global file`, async () =>
    withAgentDir(async (dir) => {
      const first = setupExtension();
      const second = setupExtension();
      await toggle(first, model, speed);
      assert.equal(existsSync(join(dir, SERVICE_TIER_CONFIG_FILE)), false);
      assert.deepEqual(await request(first, model), {
        model: model?.id, service_tier: tier,
      });
      assert.deepEqual(await request(second, model), { model: model?.id });
      assert.equal(footerText(first), footer);
      assert.equal(footerText(second), "");
      assert.equal(first.notifications.at(-1)?.message,
        `OpenAI Codex service tier for this session: ${tier}`);

      await toggle(first, anthropicModel);
      await first.emitPiEvent("model_select", {}, first.context(anthropicModel));
      assert.deepEqual(await request(first, anthropicModel), {
        model: anthropicModel?.id, speed: "fast",
      });
      await toggle(first, model, speed);
      assert.deepEqual(await request(first, model), { model: model?.id });
      assert.equal(footerText(first), "");
      assert.equal(first.notifications.at(-1)?.message,
        "OpenAI Codex service tier for this session: off");
      await first.emitPiEvent("model_select", {}, first.context(anthropicModel));
      assert.equal(footerText(first), "⚡");
      const entry = first.sessionManager.getLeafEntry();
      assert.equal(entry?.type, "custom");
      if (entry?.type !== "custom") throw new Error("Missing session snapshot");
      assert.equal(entry.customType, SERVICE_TIER_SESSION_ENTRY);
      assert.deepEqual(entry.data, {
        version: 1, overrides: { "openai-codex": "", anthropic: "fast" },
      });
      assert.deepEqual(first.sessionManager.buildSessionContext().messages, []);
    }));

  test(`/${speed} off masks global defaults while untouched providers keep inheriting`, async () =>
    withAgentDir(async (dir) => {
      const configPath = join(dir, SERVICE_TIER_CONFIG_FILE);
      writeServiceTierConfigSnapshot({ "openai-codex": tier, anthropic: "standard" });
      const original = readFileSync(configPath, "utf8");
      const first = setupExtension();
      await toggle(first, model, speed);
      assert.equal(readFileSync(configPath, "utf8"), original);
      assert.deepEqual(await request(first, model), { model: model?.id });
      const restored = setupExtension(first.sessionManager);
      await restored.emitPiEvent("session_start", { reason: "reload" }, restored.context(model));
      assert.deepEqual(await request(restored, model), { model: model?.id });
      assert.equal(footerText(restored), "");
      assert.deepEqual(await request(setupExtension(), model), {
        model: model?.id, service_tier: tier,
      });

      const changed = tier === "priority" ? "ultrafast" : "priority";
      writeServiceTierConfigSnapshot({ "openai-codex": changed, anthropic: "priority" });
      assert.deepEqual(await request(first, model), { model: model?.id });
      assert.deepEqual(await request(first, anthropicModel), {
        model: anthropicModel?.id, service_tier: "auto",
      });
      assert.deepEqual(await request(setupExtension(), model), {
        model: model?.id, service_tier: changed,
      });
      await toggle(first, model, speed);
      assert.deepEqual(await request(first, model), {
        model: model?.id, service_tier: tier,
      });
      assert.equal(loadServiceTierConfig()["openai-codex"], changed);
    }));

  test(`/${speed} restoration survives reload, resume, compaction, forks, and tree navigation`, async () =>
    withAgentDir(async (dir) => {
      const sm = SessionManager.create(dir, join(dir, "sessions"));
      const root = sm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
      // Pi flushes sessions after an assistant response; use a real persisted session.
      sm.appendMessage({
        role: "assistant", content: [], api: "openai-codex-responses",
        provider: "openai-codex", model: model!.id, stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(),
      });
      const original = setupExtension(sm);
      await toggle(original, model, speed);
      const on = sm.getLeafId()!;
      await toggle(original, model, speed);
      const off = sm.getLeafId()!;

      const reopened = SessionManager.open(sm.getSessionFile()!);
      const resumed = setupExtension(reopened);
      await resumed.emitPiEvent("session_start", { reason: "resume" }, resumed.context(model));
      assert.deepEqual(await request(resumed, model), { model: model?.id });
      await toggle(resumed, model, speed);
      assert.deepEqual(await request(resumed, model), { model: model?.id, service_tier: tier });

      sm.branch(on);
      await original.emitPiEvent("session_tree", {}, original.context(model));
      assert.equal(footerText(original), footer);
      assert.deepEqual(await request(original, model), { model: model?.id, service_tier: tier });
      sm.appendCompaction("summary", root, 100);
      const reloaded = setupExtension(sm);
      await reloaded.emitPiEvent("session_start", { reason: "reload" }, reloaded.context(model));
      assert.equal(footerText(reloaded), footer);

      const forkPath = sm.createBranchedSession(on)!;
      const forked = setupExtension(SessionManager.open(forkPath));
      await forked.emitPiEvent("session_start", { reason: "fork" }, forked.context(model));
      assert.equal(footerText(forked), footer);
      await toggle(forked, model, speed);
      assert.deepEqual(await request(reloaded, model), { model: model?.id, service_tier: tier });

      // Use the reopened original because createBranchedSession switches its manager.
      reopened.branch(off);
      await resumed.emitPiEvent("session_tree", {}, resumed.context(model));
      assert.equal(footerText(resumed), "");
      reopened.branch(root);
      await resumed.emitPiEvent("session_tree", {}, resumed.context(model));
      await toggle(resumed, model, speed);
      assert.equal(footerText(resumed), footer);

      const fresh = setupExtension();
      await fresh.emitPiEvent("session_start", { reason: "new" }, fresh.context(model));
      assert.deepEqual(await request(fresh, model), { model: model?.id });
    }));

  test(`/${speed} rejects unsupported provider/APIs and invalid global configuration without changing overrides`, async () =>
    withAgentDir(async (dir) => {
      writeServiceTierConfigSnapshot({ "openai-codex": tier });
      const harness = setupExtension();
      const unsupported = [
        undefined,
        { provider: "openrouter", api: "openai-responses", id: "gpt-6-astra" },
        { provider: "openai", api: "openai-completions", id: "gpt-6-astra" },
      ];
      if (speed === "ultrafast") {
        unsupported.push(anthropicModel,
          { provider: "google", api: "google-generative-ai", id: "gemini-3-pro" });
      }
      const command = harness.commands.get(speed);
      assert.ok(command, `Missing /${speed} command`);
      for (const unsupportedModel of unsupported) {
        await command.handler("", harness.context(unsupportedModel as ExtensionContext["model"]));
      }
      const label = speed === "ultrafast" ? "Ultrafast mode" : "Fast mode";
      assert.deepEqual({
        notifications: harness.notifications,
        entries: harness.sessionManager.getEntries(),
        defaults: loadServiceTierConfig(),
        payload: await request(harness, model),
      }, {
        notifications: unsupported.map((model) => ({
          type: "warning",
          message: `${label} is not supported for ${model ? `${model.provider}/${model.id}` : "the current model"}.`,
        })),
        entries: [],
        defaults: { "openai-codex": tier },
        payload: { model: model?.id, service_tier: tier },
      });
      const configPath = join(dir, SERVICE_TIER_CONFIG_FILE);
      writeFileSync(configPath, '{"serviceTier":"priority"}');
      const originalWarn = console.warn;
      console.warn = () => {};
      try {
        await toggle(harness, model, speed);
      } finally {
        console.warn = originalWarn;
      }
      assert.equal(harness.notifications.at(-1)?.type, "error");
      assert.deepEqual(harness.sessionManager.getEntries(), []);
      assert.equal(readFileSync(configPath, "utf8"), '{"serviceTier":"priority"}');
    }));
}

test("child hooks capture restored overrides before session_start", async () =>
  withAgentDir(async () => {
    writeServiceTierConfigSnapshot({ "openai-codex": "priority", anthropic: "priority" });
    const parent = SessionManager.inMemory();
    parent.appendCustomEntry(SERVICE_TIER_SESSION_ENTRY, {
      version: 1, overrides: { "openai-codex": "" },
    });
    const harness = setupExtension(parent);
    let hooks: ReturnType<typeof createAgentHooks> | undefined;
    harness.emitExtensionEvent("pi-agents:hooks:discover", {
      protocol: 1,
      register(value: ReturnType<typeof createAgentHooks>) { hooks = value; },
    });
    assert.ok(hooks);
    const state = hooks.onAgentCreate({ parent: { branch: parent.getBranch() } });
    assert.equal(hooks.onAgentRequest({ state, model: codexModel! }, {}), undefined);
    assert.deepEqual(hooks.onAgentRequest({ state, model: anthropicModel! }, {}), { service_tier: "auto" });
  }));

for (const { speed } of SPEED_CASES) {
  const model = codexModel;
  test(`failed session persistence does not activate /${speed}`, async () =>
    withAgentDir(async () => {
      const harness = setupExtension();
      harness.sessionManager.appendCustomEntry = () => { throw new Error("disk full"); };
      await toggle(harness, model, speed);
      assert.equal(harness.notifications.at(-1)?.type, "error");
      assert.match(harness.notifications.at(-1)?.message ?? "", /disk full/);
      assert.deepEqual(await request(harness, model), { model: model?.id });
    }));
}

test("/service-tier edits global defaults without overwriting session overrides", async () =>
  withAgentDir(async () => {
    initTheme("dark");
    const harness = setupExtension();
    await toggle(harness, codexModel, "ultrafast"); // Global still off.
    const ctx = harness.context(codexModel);
    let closed = false;
    ctx.ui.custom = async (factory) => {
      const component = await factory(
        { requestRender() {} } as TUI,
        { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme,
        {} as KeybindingsManager,
        () => { closed = true; },
      );
      assert.match(component.render(100).join("\n"), /Global service tier defaults/);
      component.handleInput!(" "); // Global off -> priority, not session ultrafast -> off.
      component.handleInput!("\x1b");
      return undefined as never;
    };
    await harness.commands.get("service-tier")!.handler("", ctx);
    assert.equal(closed, true);
    assert.deepEqual(loadServiceTierConfig(), { "openai-codex": "priority" });
    assert.deepEqual(await request(harness), { model: codexModel?.id, service_tier: "ultrafast" });
    assert.equal(footerText(harness), "⚡⚡");
    assert.deepEqual(await request(setupExtension()), { model: codexModel?.id, service_tier: "priority" });
    assert.equal(harness.sessionManager.getEntries().length, 1);
  }));

test("parseServiceTierFlag accepts off and provider:tier pairs", () => {
  assert.deepEqual(parseServiceTierFlag("off"), {});
  assert.deepEqual(parseServiceTierFlag("  off  "), {});
  assert.deepEqual(parseServiceTierFlag("openai-codex:priority, anthropic:standard"), {
    "openai-codex": "priority",
    anthropic: "standard",
  });
  assert.throws(
    () => parseServiceTierFlag("openai-codex"),
    /expected off or provider:tier pairs/,
  );
  assert.throws(
    () => parseServiceTierFlag("nope:priority"),
    /unknown provider "nope"/,
  );
  assert.throws(
    () => parseServiceTierFlag("openai:flex,openai:priority"),
    /set more than once/,
  );
  assert.throws(
    () => parseServiceTierFlag("openai-codex:standard"),
    /has no service tier "standard"/,
  );
  assert.throws(
    () => parseServiceTierFlag("anthropic:off"),
    /omit providers to leave them off/,
  );
  for (const value of ["", "fast", "openai:flex:x", "openai:flex,", "openai:"]) {
    assert.throws(() => parseServiceTierFlag(value), /--service-tier/, value);
  }
});

test("--service-tier replaces global defaults hermetically under session overrides", async () =>
  withAgentDir(async () => {
    writeServiceTierConfigSnapshot({ "openai-codex": "priority", anthropic: "priority" });
    const harness = setupExtension(undefined, { "service-tier": "openai-codex:ultrafast" });
    await harness.emitPiEvent("session_start", {}, harness.context(codexModel));
    assert.deepEqual(await request(harness), { model: codexModel?.id, service_tier: "ultrafast" });
    assert.equal(footerText(harness), "⚡⚡");
    // Unlisted providers stay off instead of inheriting service-tier.json.
    assert.deepEqual(await request(harness, anthropicModel), { model: anthropicModel?.id });

    await toggle(harness, anthropicModel);
    assert.deepEqual(await request(harness, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
    assert.deepEqual(await request(harness), { model: codexModel?.id, service_tier: "ultrafast" });
    // Only the session choice is saved; flag defaults are never persisted.
    assert.deepEqual(
      harness.sessionManager.getEntries().map((entry) => entry.type === "custom" && entry.data),
      [{ version: 1, overrides: { anthropic: "fast" } }],
    );
    const reopened = setupExtension(harness.sessionManager);
    await reopened.emitPiEvent("session_start", {}, reopened.context(codexModel));
    assert.deepEqual(await request(reopened), { model: codexModel?.id, service_tier: "priority" });
    assert.deepEqual(await request(reopened, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });

    const offHarness = setupExtension(undefined, { "service-tier": "off" });
    await offHarness.emitPiEvent("session_start", {}, offHarness.context(codexModel));
    assert.deepEqual(await request(offHarness), { model: codexModel?.id });
    assert.equal(footerText(offHarness), "");
  }));

test("/service-tier edits global defaults without overriding active --service-tier in this process", async () =>
  withAgentDir(async () => {
    initTheme("dark");
    const harness = setupExtension(undefined, { "service-tier": "off" });
    await harness.emitPiEvent("session_start", {}, harness.context(codexModel));
    const ctx = harness.context(codexModel);
    ctx.ui.custom = async (factory) => {
      const component = await factory(
        { requestRender() {} } as TUI,
        { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme,
        {} as KeybindingsManager,
        () => {},
      );
      assert.match(
        component.render(100).join("\n"),
        /--service-tier replaces global defaults in this process/,
      );
      component.handleInput!(" "); // Global off -> priority.
      component.handleInput!("\x1b");
      return undefined as never;
    };
    await harness.commands.get("service-tier")!.handler("", ctx);
    assert.deepEqual(loadServiceTierConfig(), { "openai-codex": "priority" });
    assert.deepEqual(await request(harness), { model: codexModel?.id });
    assert.equal(footerText(harness), "");
  }));

test("child hooks capture --service-tier defaults hermetically", async () =>
  withAgentDir(async () => {
    writeServiceTierConfigSnapshot({ "openai-codex": "priority" });
    const parent = SessionManager.inMemory();
    const harness = setupExtension(parent, { "service-tier": "anthropic:priority" });
    let hooks: ReturnType<typeof createAgentHooks> | undefined;
    harness.emitExtensionEvent("pi-agents:hooks:discover", {
      protocol: 1,
      register(value: ReturnType<typeof createAgentHooks>) { hooks = value; },
    });
    assert.ok(hooks);
    const state = hooks.onAgentCreate({ parent: { branch: parent.getBranch() } });
    assert.equal(hooks.onAgentRequest({ state, model: codexModel! }, {}), undefined);
    assert.deepEqual(hooks.onAgentRequest({ state, model: anthropicModel! }, {}), { service_tier: "auto" });
  }));

test("valid --service-tier ignores a malformed global file for requests and session toggles", async () =>
  withAgentDir(async (dir) => {
    const configPath = join(dir, SERVICE_TIER_CONFIG_FILE);
    writeFileSync(configPath, "{");
    const harness = setupExtension(undefined, { "service-tier": "openai-codex:priority" });
    assert.deepEqual(await request(harness), { model: codexModel?.id, service_tier: "priority" });
    await toggle(harness);
    assert.deepEqual(await request(harness), { model: codexModel?.id });
    // Unlisted providers are cleanly off too; global file is never consulted.
    await toggle(harness, anthropicModel);
    assert.deepEqual(await request(harness, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
    assert.deepEqual(
      harness.sessionManager.getEntries().map((entry) => entry.type === "custom" && entry.data),
      [
        { version: 1, overrides: { "openai-codex": "" } },
        { version: 1, overrides: { "openai-codex": "", anthropic: "fast" } },
      ],
    );
    assert.equal(readFileSync(configPath, "utf8"), "{");
  }));

test("an invalid --service-tier fails closed, warns once, and blocks toggles", async () =>
  withAgentDir(async () => {
    writeServiceTierConfigSnapshot({ "openai-codex": "priority" });
    const harness = setupExtension(undefined, { "service-tier": "fast" });
    const originalWarn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (message: unknown) => { warnings.push(message); };
    try {
      assert.deepEqual(await request(harness), { model: codexModel?.id });
      await request(harness);
      await toggle(harness);
    } finally {
      console.warn = originalWarn;
    }
    assert.deepEqual(warnings, [
      'pi-service-tier: --service-tier: expected off or provider:tier pairs, got "fast"',
    ]);
    assert.equal(harness.notifications.at(-1)?.type, "error");
    assert.match(harness.notifications.at(-1)?.message ?? "", /Invalid service tier flag/);
    assert.equal(harness.sessionManager.getEntries().length, 0);
  }));

test("Pi CLI parsing and /reload retain --service-tier under session overrides", async () =>
  withAgentDir(async (dir) => {
    writeServiceTierConfigSnapshot({
      openai: "priority",
      "openai-codex": "priority",
      anthropic: "priority",
    });

    const parsed = parseArgs(["--service-tier=openai-codex:ultrafast,anthropic:standard"]);
    assert.deepEqual(parsed.diagnostics, []);

    const services = await createAgentSessionServices({
      cwd: dir,
      agentDir: dir,
      extensionFlagValues: parsed.unknownFlags,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [serviceTierExtension],
      },
    });
    assert.deepEqual(services.diagnostics, []);

    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager: SessionManager.inMemory(),
      model: codexModel,
    });
    try {
      await session.bindExtensions({
        onError: (err) => {
          throw err.error;
        },
      });
      const runner = session.extensionRunner!;

      assert.deepEqual(
        await runner.emitBeforeProviderRequest({ model: codexModel!.id }),
        { model: codexModel!.id, service_tier: "ultrafast" },
      );

      // Session /fast overrides the flag for openai-codex.
      await runner.getCommand("fast")!.handler("", runner.createCommandContext());
      assert.deepEqual(
        await runner.emitBeforeProviderRequest({ model: codexModel!.id }),
        { model: codexModel!.id, service_tier: "priority" },
      );

      // Reloading keeps both the parsed CLI flag and session-override precedence.
      await session.reload();
      const reloadedRunner = session.extensionRunner!;

      assert.deepEqual(
        await reloadedRunner.emitBeforeProviderRequest({ model: codexModel!.id }),
        { model: codexModel!.id, service_tier: "priority" },
      );

      session.agent.state.model = anthropicModel!;
      assert.deepEqual(
        await reloadedRunner.emitBeforeProviderRequest({ model: anthropicModel!.id }),
        { model: anthropicModel!.id, service_tier: "standard_only" },
      );

      const openaiModel = {
        provider: "openai",
        api: "openai-responses",
        id: "gpt-5.4",
      } as NonNullable<ExtensionContext["model"]>;
      session.agent.state.model = openaiModel;
      assert.deepEqual(
        await reloadedRunner.emitBeforeProviderRequest({ model: openaiModel.id }),
        { model: openaiModel.id },
      );
    } finally {
      session.dispose();
    }
  }));

test("Google Vertex sends tier header without body serviceTier while Google Gemini sends body serviceTier", async () => {
  const originalFetch = globalThis.fetch;
  const captureWireRequest = async (
    runStream: (onPayload: (params: unknown, model: unknown) => unknown) => AsyncIterable<unknown>,
  ) => {
    let captured:
      | { url: string; headers: Record<string, string>; body: Record<string, unknown> }
      | undefined;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = {
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      };
      throw new Error("stop-after-capture");
    }) as typeof globalThis.fetch;
    try {
      for await (const _ of runStream((payload, model) =>
        applyServiceTierToPayload(
          payload,
          { "google-vertex": "priority", google: "flex" },
          model as Parameters<typeof applyServiceTierToPayload>[2],
        ),
      )) {
        // Consume stream until the mock fetch aborts it.
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.ok(captured, "Expected request to reach fetch");
    return captured;
  };

  const vertexModel = {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "google-vertex",
    provider: "google-vertex",
    baseUrl: "https://{location}-aiplatform.googleapis.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1000,
    headers: { "X-Custom-Model": "keep-me" },
  } as Parameters<typeof streamVertex>[0];

  const vertexWire = await captureWireRequest((onPayload) =>
    streamVertex(
      vertexModel,
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      {
        apiKey: "test-vertex-key",
        headers: { "X-Custom-Option": "keep-me-too" },
        onPayload: (payload, model) => onPayload(payload, model),
      },
    ),
  );
  assert.equal(vertexWire.headers["x-vertex-ai-llm-shared-request-type"], "priority");
  assert.equal(vertexWire.headers["x-custom-model"], "keep-me");
  assert.equal(vertexWire.headers["x-custom-option"], "keep-me-too");
  assert.equal("serviceTier" in vertexWire.body, false);

  const googleModel = {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "google-generative-ai",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1000,
  } as Parameters<typeof streamGoogle>[0];

  const googleWire = await captureWireRequest((onPayload) =>
    streamGoogle(
      googleModel,
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      {
        apiKey: "test-google-key",
        onPayload: (payload, model) => onPayload(payload, model),
      },
    ),
  );
  assert.equal(googleWire.body.serviceTier, "flex");
  assert.equal("x-vertex-ai-llm-shared-request-type" in googleWire.headers, false);
});

test("Anthropic fast mode reaches the wire as speed, without a service tier", async () => {
  const model = {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1000,
  } as Parameters<typeof streamAnthropic>[0];
  let body: Record<string, unknown> | undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response("{}", { status: 400 });
  }) as typeof globalThis.fetch;
  try {
    for await (const _ of streamAnthropic(
      model,
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      {
        apiKey: "test-anthropic-key",
        onPayload: (payload, requestModel) =>
          applyServiceTierToPayload(payload, { anthropic: "fast" }, requestModel),
      },
    )) {
      // Consume the stream until the rejected request ends it.
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(body?.speed, "fast");
  assert.equal("service_tier" in body!, false);
});

test("tiers reach only the models that accept them", () => {
  const anthropic = { provider: "anthropic", api: "anthropic-messages" };
  const openai = { provider: "openai", api: "openai-responses" };
  const codex = { provider: "openai-codex", api: "openai-codex-responses" };
  const google = { provider: "google", api: "google-generative-ai" };
  const vertex = { provider: "google-vertex", api: "google-vertex" };
  for (const [model, tier, accepted, rejected] of [
    [anthropic, "fast",
      ["claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5"],
      ["claude-opus-5-6", "claude-opus-5", "claude-sonnet-5-6", undefined]],
    // The legacy tier keeps its meaning and never turns on premium pricing.
    [anthropic, "priority", ["claude-opus-5-5", "claude-opus-5-6"], []],
    [openai, "flex",
      ["gpt-5.5", "gpt-5.4-2026-03-05", "gpt-6-astra", "gpt-6.1-terra", "o3"],
      ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-7", "gpt-6-astra-healthcare",
        "gpt-5.2-pro", "gpt-5.3-codex", "gpt-4o", "chat-latest", undefined]],
    [openai, "priority", ["gpt-6.2-sol", "gpt-6.3-astra"], []],
    [codex, "flex", [], ["gpt-6-astra", "gpt-6.2-sol"]],
    [google, "flex", ["gemini-3.8-flash", "gemini-4-neon"], []],
    [vertex, "flex",
      ["gemini-3-flash-preview", "gemini-3.8-flash"],
      ["gemini-4-hydrogen", "gemini-helium", "gemini-2.5-pro", undefined]],
    [vertex, "priority", ["gemini-4-hydrogen"], []],
  ] as const) {
    const config = { [model.provider]: tier };
    for (const id of accepted) {
      assert.equal(resolveEffectiveServiceTier(config, { ...model, id }), tier, `${id} ${tier}`);
      assert.ok(applyServiceTierToPayload({}, config, { ...model, id }), `${id} ${tier}`);
    }
    for (const id of rejected) {
      assert.equal(resolveEffectiveServiceTier(config, { ...model, id }), "", `${id} ${tier}`);
      assert.equal(applyServiceTierToPayload({}, config, { ...model, id }), undefined, `${id} ${tier}`);
    }
  }
});

test("/fast warns on Anthropic models without fast mode and pauses when switching to one", async () =>
  withAgentDir(async () => {
    const unsupported = { ...anthropicModel, id: "claude-opus-5-6" } as ExtensionContext["model"];
    const harness = setupExtension();
    await toggle(harness, unsupported);
    assert.deepEqual(harness.notifications, [{
      type: "warning",
      message: "Fast mode is not supported for anthropic/claude-opus-5-6.",
    }]);
    assert.equal(harness.sessionManager.getEntries().length, 0);

    await toggle(harness, anthropicModel);
    assert.equal(footerText(harness), "⚡");
    await harness.emitPiEvent("model_select", {}, harness.context(unsupported));
    assert.equal(footerText(harness), "");
    assert.deepEqual(await request(harness, unsupported), { model: "claude-opus-5-6" });
    assert.deepEqual(await request(harness, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
  }));

test("saved Codex flex settings stay valid but are neither sent nor offered", async () =>
  withAgentDir(async () => {
    const config = { "openai-codex": "flex", anthropic: "priority" } as const;
    writeServiceTierConfigSnapshot(config);
    assert.deepEqual(loadServiceTierConfig(), config);
    assert.deepEqual(parseServiceTierFlag("openai-codex:flex"), { "openai-codex": "flex" });
    const harness = setupExtension();
    assert.deepEqual(await request(harness), { model: codexModel?.id });
    // The rest of the file still applies.
    assert.deepEqual(await request(harness, anthropicModel), {
      model: anthropicModel?.id, service_tier: "auto",
    });
    const item = createServiceTierSections(config, codexModel)[0]?.items[0];
    assert.equal(item?.currentValue, "flex");
    assert.deepEqual(item?.values, ["off", "priority", "ultrafast"]);
  }));

test("the settings editor explains fast pricing and tiers the model lacks", () => {
  const describe = (id: string) => createServiceTierSections({}, {
    provider: "anthropic", api: "anthropic-messages", id,
  })[0]?.items[0]?.description;
  assert.equal(describe("claude-opus-5-5"),
    "Anthropic supports fast, priority, standard. fast has premium pricing.");
  assert.equal(describe("claude-opus-5-6"),
    "Anthropic supports fast, priority, standard. fast has premium pricing. Not available for claude-opus-5-6: fast.");
});

test("an invalid --service-tier also disables restored session overrides", async () =>
  withAgentDir(async () => {
    const parent = SessionManager.inMemory();
    parent.appendCustomEntry(SERVICE_TIER_SESSION_ENTRY, {
      version: 1, overrides: { anthropic: "fast" },
    });
    const harness = setupExtension(parent, { "service-tier": "anthropic:typo" });
    let hooks: ReturnType<typeof createAgentHooks> | undefined;
    harness.emitExtensionEvent("pi-agents:hooks:discover", {
      protocol: 1,
      register(value: ReturnType<typeof createAgentHooks>) { hooks = value; },
    });
    assert.ok(hooks);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await harness.emitPiEvent("session_start", {}, harness.context(anthropicModel));
      assert.deepEqual(await request(harness, anthropicModel), { model: anthropicModel?.id });
      assert.equal(footerText(harness), "");
      const state = hooks.onAgentCreate({ parent: { branch: parent.getBranch() } });
      assert.equal(hooks.onAgentRequest({ state, model: anthropicModel! }, {}), undefined);
    } finally {
      console.warn = originalWarn;
    }
    // The saved choice applies again once the flag is fixed.
    const reopened = setupExtension(parent);
    await reopened.emitPiEvent("session_start", {}, reopened.context(anthropicModel));
    assert.deepEqual(await request(reopened, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
  }));

const FAST_REFUSED = {
  role: "assistant",
  stopReason: "error",
  errorMessage:
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required for fast mode."}}',
};
const FAST_RATE_LIMITED = {
  ...FAST_REFUSED,
  errorMessage: "429 This request would exceed your rate limit of 2000000 fast mode input tokens per minute.",
};

test("only missing credits count as a fast mode refusal", () => {
  assert.equal(isFastModeRefusal(FAST_REFUSED), true);
  for (const message of [
    FAST_RATE_LIMITED,
    { ...FAST_REFUSED, errorMessage: "400 Your credit balance is too low." },
    { ...FAST_REFUSED, stopReason: "stop" },
    { stopReason: "error" },
  ]) {
    assert.equal(isFastModeRefusal(message), false);
  }
});

test("a fast mode refusal turns it off for the session so that the retry succeeds", async () =>
  withAgentDir(async () => {
    const config = { anthropic: "fast", openai: "priority" } as const;
    writeServiceTierConfigSnapshot(config);
    const harness = setupExtension();
    const ctx = harness.context(anthropicModel);
    await harness.emitPiEvent("session_start", {}, ctx);

    await request(harness, anthropicModel);
    await harness.emitPiEvent("message_end", { message: FAST_RATE_LIMITED }, ctx);
    assert.deepEqual(await request(harness, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
    assert.equal(harness.notifications.length, 0);

    await harness.emitPiEvent("message_end", { message: FAST_REFUSED }, ctx);
    assert.deepEqual(await request(harness, anthropicModel), { model: anthropicModel?.id });
    assert.equal(footerText(harness), "");
    assert.equal(harness.notifications.length, 1);
    assert.match(harness.notifications[0]?.message ?? "", /usage credits/);
    // Saved for the session, not as a global default.
    const resumed = setupExtension(harness.sessionManager);
    await resumed.emitPiEvent("session_start", {}, ctx);
    assert.deepEqual(await request(resumed, anthropicModel), { model: anthropicModel?.id });
    assert.deepEqual(loadServiceTierConfig(), config);

    // Another refusal has nothing left to turn off; /fast tries again.
    await harness.emitPiEvent("message_end", { message: FAST_REFUSED }, ctx);
    assert.equal(harness.notifications.length, 1);
    await toggle(harness, anthropicModel);
    assert.deepEqual(await request(harness, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
  }));

test("a fast mode refusal stops fast requests even if the session can't be saved", async () =>
  withAgentDir(async () => {
    const harness = setupExtension();
    await toggle(harness, anthropicModel);
    harness.sessionManager.appendCustomEntry = () => { throw new Error("disk full"); };
    await request(harness, anthropicModel);
    // Print mode has no UI to notify, so both messages go to stderr.
    const ctx = { ...harness.context(anthropicModel), hasUI: false };
    const notified = harness.notifications.length;
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (message: string) => { warnings.push(message); };
    try {
      await harness.emitPiEvent("message_end", { message: FAST_REFUSED }, ctx);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(harness.notifications.length, notified);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] ?? "", /disk full/);
    assert.match(warnings[1] ?? "", /usage credits/);
    assert.deepEqual(await request(harness, anthropicModel), { model: anthropicModel?.id });
  }));

test("a fast mode refusal counts for the request's model, not the current one", async () =>
  withAgentDir(async () => {
    const other = { ...anthropicModel, id: "claude-opus-5-6" } as ExtensionContext["model"];
    const harness = setupExtension();
    await toggle(harness, anthropicModel);
    // The user switches models while the request is pending, and back before the retry.
    await request(harness, anthropicModel);
    await harness.emitPiEvent("message_end", { message: FAST_REFUSED }, harness.context(other));
    assert.deepEqual(await request(harness, anthropicModel), { model: anthropicModel?.id });

    // A refusal of a request without fast mode from here isn't ours to handle.
    const unrelated = setupExtension();
    await toggle(unrelated, anthropicModel);
    await request(unrelated, other);
    await unrelated.emitPiEvent(
      "message_end", { message: FAST_REFUSED }, unrelated.context(anthropicModel),
    );
    assert.deepEqual(await request(unrelated, anthropicModel), {
      model: anthropicModel?.id, speed: "fast",
    });
  }));
