---
title: Anthropic fast mode without usage credits
type: bugfix
authors:
  - mavam
prs:
  - 12
created: 2026-12-29T15:48:59.763364Z
---

`/fast` no longer blocks requests to Anthropic when your account has no usage credits, which Claude subscriptions need for fast mode. Previously, Pi repeated the refused request until it ran out of retries, which could take minutes, and then failed.

The extension now turns fast mode off for the session, explains why, and lets Pi's retry continue at standard speed. Run `/fast` to try again. Child agents also continue at standard speed with pi-agents 0.47.0 or later.
