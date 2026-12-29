---
title: Anthropic fast mode without usage credits
type: bugfix
authors:
  - mavam
prs:
  - 12
created: 2026-12-29T15:55:11.849182Z
---

`/fast` no longer blocks requests to Anthropic when your account has no usage credits, which Claude subscriptions need for fast mode. Previously, Pi repeated the refused request until it ran out of retries, which could take minutes, and then failed.

The extension now turns fast mode off for the session and explains why. If automatic retries are on, as by default, Pi then continues at standard speed. Run `/fast` to try again. Child agents also continue at standard speed with pi-agents 0.47.0 or later.
