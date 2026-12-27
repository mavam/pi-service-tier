---
title: Saved tiers with an invalid service tier flag
type: bugfix
authors:
  - mavam
created: 2026-12-26T13:12:34.03527Z
---

An invalid `--service-tier` value now disables tiers that the session saved with `/fast` or `/ultrafast`, for both the session and the agents it creates. Previously, a resumed session kept requesting a paid tier, and the commands refused to turn it off.
