Turn on Anthropic's fast mode with /fast, and see the requested tier in Pi's built-in footer. The extension now sends a tier only to models that support it, and an invalid --service-tier flag turns off saved tiers too.

## 🚀 Features

### Service tier in Pi's built-in footer

Pi's built-in footer now shows `⚡⚡` for ultrafast and `⚡` for other active tiers. Custom footers that display Pi extension statuses also show the indicator.

*By @isty2e in #10.*

## 🐞 Bug fixes

### Anthropic fast mode

`/fast` now turns on Anthropic's fast mode for Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5. Previously, it sent `service_tier: "auto"`, which is the API default and didn't change the speed.

Fast mode has premium pricing, so it uses a new `fast` tier instead of changing what `priority` means. Existing `anthropic: "priority"` settings keep their behavior and cost. To use fast mode by default, set `anthropic` to `fast`.

On other Anthropic models, `/fast` shows a warning, and a `fast` setting has no effect.

*By @mavam.*

### Flex tier only for models that support it

The extension no longer requests the `flex` tier for models that don't support it, where requests could fail:

- `openai`: models that aren't in OpenAI's Flex price list, such as GPT-6.2 and later
- `openai-codex`: all models
- `google-vertex`: models other than Gemini 3

These requests now use the provider's default tier, and the footer widget stays hidden. `/service-tier` no longer offers `flex` for `openai-codex`. Existing settings remain valid but have no effect.

*By @mavam.*

### Saved tiers with an invalid service tier flag

An invalid `--service-tier` value now disables tiers that the session saved with `/fast` or `/ultrafast`, for both the session and the agents it creates. Previously, a resumed session kept requesting a paid tier, and the commands refused to turn it off.

*By @mavam.*
