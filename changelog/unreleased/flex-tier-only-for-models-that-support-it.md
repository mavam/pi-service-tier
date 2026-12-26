---
title: Flex tier only for models that support it
type: bugfix
authors:
  - mavam
created: 2026-12-26T13:07:44.228084Z
---

The extension no longer requests the `flex` tier where the provider rejects it, which made every request fail:

- `openai`: GPT-6.2 and later models
- `openai-codex`: all models
- `google-vertex`: models other than Gemini 3

These requests now use the provider's default tier, and the footer widget stays hidden. `/service-tier` no longer offers `flex` for `openai-codex`. Existing settings remain valid but have no effect.
