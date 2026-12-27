---
title: Anthropic fast mode
type: bugfix
authors:
  - mavam
created: 2026-12-26T13:07:43.464947Z
---

`/fast` now turns on Anthropic's fast mode for Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5. Previously, it sent `service_tier: "auto"`, which is the API default and didn't change the speed.

Fast mode has premium pricing, so it uses a new `fast` tier instead of changing what `priority` means. Existing `anthropic: "priority"` settings keep their behavior and cost. To use fast mode by default, set `anthropic` to `fast`.

On other Anthropic models, `/fast` shows a warning, and a `fast` setting has no effect.
