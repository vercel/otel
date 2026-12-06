---
"@vercel/otel": patch
---

Parse `OTEL_SDK_DISABLED` as a boolean so explicitly setting it to `false` keeps the SDK enabled.
