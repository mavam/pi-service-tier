Requests to Anthropic no longer get stuck when fast mode is on but your account has no usage credits. The extension turns fast mode off for the session, explains why, and lets Pi continue at standard speed.

## 🐞 Bug fixes

### Anthropic fast mode without usage credits

`/fast` no longer blocks requests to Anthropic when your account has no usage credits, which Claude subscriptions need for fast mode. Previously, Pi repeated the refused request until it ran out of retries, which could take minutes, and then failed.

The extension now turns fast mode off for the session and explains why. If automatic retries are on, as by default, Pi then continues at standard speed. Run `/fast` to try again. Child agents also continue at standard speed with pi-agents 0.47.0 or later.

*By @mavam in #12.*
