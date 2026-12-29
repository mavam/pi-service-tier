# ⚡ pi-service-tier

A [Pi](https://pi.dev) extension that toggles fast mode and applies provider
service tiers.

## 🚀 Installation

```sh
pi install npm:pi-service-tier
```

## ✨ What it does

- Adds service tier parameters to supported provider requests when a tier is
  configured
- Adds `/fast` and `/ultrafast` to toggle the current model provider between
  the selected speed and off for this session only
- Adds `/service-tier` to configure global defaults for all supported providers
  from an interactive modal
- Shows the requested service tier in Pi's built-in footer and `pi-fancy-footer`

## 🚀 Commands

- `/fast`: toggles the current model's provider between its fast tier and off
  **in this session**, without changing other sessions or your global defaults.
  The fast tier is `fast` for Anthropic and `priority` for all other providers.

- `/ultrafast`: toggles between `ultrafast` and off **in this session** for
  `openai` and `openai-codex` (including additional accounts on their official
  endpoints). It uses the same provider override as `/fast`, so selecting a
  different speed replaces the active tier.

- `/service-tier`: opens an interactive editor for **global defaults**. The
  current model's provider appears first, followed by the remaining supported
  providers. Press Enter or Space to cycle through `off` and the provider-specific
  tiers. Session overrides take precedence over these defaults.

### Session scope

To speed up a session, run `/fast` or `/ultrafast`. Run the same command again to
turn that mode off. Each supported provider has one override (shared with any
additional accounts for that provider), so switching models preserves your
choices. Turning either mode off disables this extension's tier injection, even
if a global tier is configured. The command leaves other request parameters
unchanged.

| Current tier  | `/fast`    | `/ultrafast` |
| ------------- | ---------- | ------------ |
| Off or `flex` | `priority` | `ultrafast`  |
| `priority`    | Off        | `ultrafast`  |
| `ultrafast`   | `priority` | Off          |

For Anthropic, `/fast` toggles between `fast` and off, and replaces `priority` or
`standard`.

Both commands remain listed on all providers. Running them on an unsupported
model produces a warning without changing settings.

Overrides are saved with the session and restored on resume or extension reload.
They follow the active conversation branch: `/tree` restores the choices at the
selected point, and `/fork` or `/clone` inherits the choices on the copied branch.
Later toggles in a fork do not affect its parent. `/new` starts without overrides
and uses your process defaults (`--service-tier` if passed, otherwise your global
defaults).

### Anthropic fast mode

The `fast` tier sends `speed: "fast"`, which turns on Anthropic's [fast mode] at
premium pricing. The extension sends it only to models with fast mode on the
Claude API: Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5. Claude Opus
5.6 doesn't have it there. Claude Opus 5 does as a research preview that requires
access from Anthropic, which the extension doesn't support.

With a Claude subscription, fast mode is paid from [usage credits] only, even if
your plan has usage left. If they're off or used up, Anthropic refuses the request.
The extension then turns fast mode off for the session and shows a warning. If
automatic retries are on in Pi, as by default, the next one continues at standard
speed. If you set `retry.provider.maxRetries`, Pi first repeats the refused request
that many times. Run `/fast` to try again.

With pi-agents 0.47.0 or later, a child agent that is refused also continues at
standard speed. Each agent finds out on its own, and tries fast mode again after
`/reload`, a session switch, or a restart.

`priority` and `standard` select whether requests may use a [Priority Tier]
commitment. They don't change the speed. Anthropic no longer sells these
commitments, and `priority` matches its default behavior.

[usage credits]: https://code.claude.com/docs/en/fast-mode#requirements
[fast mode]: https://platform.claude.com/docs/en/build-with-claude/fast-mode
[Priority Tier]: https://platform.claude.com/docs/en/api/service-tiers

### Ultrafast availability

The extension sends `service_tier: "ultrafast"` for models using the `openai`
Responses API or `openai-codex`. OpenAI determines model and account eligibility.
Pi reports provider errors without automatically selecting another tier.

[OpenAI's API documentation] describes current model availability, rate limits,
and pricing. [Codex subscription eligibility] differs from API-key access and
may require workspace permissions.

[OpenAI's API documentation]: https://developers.openai.com/api/docs/guides/ultrafast-mode
[Codex subscription eligibility]: https://learn.chatgpt.com/docs/agent-configuration/speed

### Child agents

With [pi-agents](https://github.com/mavam/pi-agents) 0.36.0 or later, which
provides [agent extension hooks](https://github.com/mavam/pi-agents/blob/main/docs/hooks.md),
new agents capture your effective service-tier settings, including session
`/fast` and `/ultrafast` overrides. Each child applies the settings for its own
provider, even when it uses a different model from the parent.

For example, enable `/fast`, then ask Pi to spawn an agent. That agent keeps
its captured settings if you toggle `/fast` again. Graph nodes capture when
the graph is created; helpers inherit their creating agent's settings.
Follow-ups, child compaction, and resumed work retain the snapshot.

This integration is optional and adds no package dependency. A snapshot from a
newer version of pi-service-tier applies the providers and tiers this version
supports. If pi-service-tier is removed, stored snapshots remain but stop
affecting requests; loading it again applies them. Parent compaction and usage-cost limitations are unchanged.

## ⚙️ Configuration

Run `/service-tier` or create `~/.pi/agent/service-tier.json` to set global defaults:

```json
{
  "openai": "priority",
  "openai-codex": "priority",
  "anthropic": "fast",
  "google": "priority",
  "google-vertex": "flex"
}
```

### Per-process defaults

`--service-tier` replaces `~/.pi/agent/service-tier.json` for one Pi process,
for example in a scripted `pi -p` run or a subprocess launcher:

```sh
pi --service-tier=off
pi --service-tier=openai-codex:priority,anthropic:standard
```

`off` disables every provider. Otherwise, list `provider:tier` pairs; any
omitted provider stays off instead of inheriting from `service-tier.json`.
Session `/fast` and `/ultrafast` overrides still take precedence and are saved
without the flag's values, so reopening the session without `--service-tier`
uses `service-tier.json` again. Agents created with `pi-agents` capture these
process defaults too, and agents created earlier keep the settings they captured.
An invalid value warns once, disables all tiers for the process and new agents,
including saved session overrides, and blocks `/fast` and `/ultrafast` toggles.

### Supported providers

| Provider        | Tiers                           | Fast tier  |
| --------------- | ------------------------------- | ---------- |
| `openai`        | `flex`, `priority`, `ultrafast` | `priority` |
| `openai-codex`  | `priority`, `ultrafast`         | `priority` |
| `anthropic`     | `fast`, `priority`, `standard`  | `fast`     |
| `google`        | `flex`, `priority`              | `priority` |
| `google-vertex` | `flex`, `priority`              | `priority` |

Some tiers work only with some of a provider's models. For other models, the
extension sends no tier and the footer indicator stays hidden:

- `fast` on `anthropic`: see [Anthropic fast mode](#anthropic-fast-mode).
- `flex` on `openai`: the models in OpenAI's [Flex price list]. OpenAI is
  retiring `flex` and won't add it to new models.
- `flex` on `google-vertex`: Gemini 3 models.

On `google-vertex`, `flex` also requires the `global` location. The extension
can't check this, so don't select `flex` if you use another location. Requests use
available Provisioned Throughput before the selected tier.

[Flex price list]: https://developers.openai.com/api/docs/pricing?latest-pricing=flex

ChatGPT accounts don't support `flex`. Existing `flex` settings for `openai-codex`
remain valid but have no effect.

To turn a provider off by default, omit its key. Only the values listed above are
accepted. Providers without a session override continue to pick up global changes
unless the process was started with `--service-tier`.
Batch APIs are separate asynchronous APIs and are not configured by this
extension.

### Additional accounts

Accounts registered under another provider name, such as
[pi-multi-pass](https://github.com/hjanuschka/pi-multi-pass)'s `anthropic-2` or
`openai-codex-2`, share the service-tier settings of the built-in provider whose
API and official endpoint they use. `/fast`, `/ultrafast`, `/service-tier`,
and the footer indicator all share that provider's setting rather than storing a
separate entry per account.

Child agents that run on an additional account need a pi-agents version later
than 0.48.0. Earlier versions don't tell extensions which endpoint a request uses,
so these agents get no service tier.

Account matching requires the exact API and `baseUrl` of Pi's built-in provider
(for example `https://api.anthropic.com` with no trailing slash or port, or
`https://{location}-aiplatform.googleapis.com` for `google-vertex`). Other
spellings and third-party proxies speaking a supported API are not matched and
receive no service tier.

## 🧩 Footer indicator

Pi's built-in footer shows `⚡⚡` for ultrafast and `⚡` for any other active
tier. The indicator disappears when the tier is off or the current model doesn't
support it. It shows the requested tier after session overrides,
not the tier the provider actually used.

Custom footers that display Pi extension statuses show the same indicator.
[pi-fancy-footer](https://github.com/mavam/pi-fancy-footer) uses its own
`pi-service-tier.service-tier` widget, with row `1`, position `8`, right alignment,
and no fill behavior by default. The extension has no package dependency on the
footer: it publishes a complete snapshot when its state changes and republishes
when the footer announces that it is ready.

## 📝 TODO

- Account for service-tier pricing in pi usage metrics. The extension currently
  injects the tier into the provider request payload, but pi's OpenAI Codex cost
  calculation reads the requested tier from provider options. Until pi exposes a
  first-class extension path for that option, displayed usage costs can omit
  flex or priority multipliers. Ultrafast and Anthropic fast mode pricing are
  also not represented by Pi's current pricing logic. Do not use displayed costs
  to estimate their charges.

## 📄 License

[MIT](LICENSE)
