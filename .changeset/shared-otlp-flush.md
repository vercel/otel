---
"@vercel/otel": minor
---

Add `flushDelayMillis`. When it is set, requests that end within that many milliseconds share one export of the automatically configured OTLP exporters, instead of sending one export each. Each request's `waitUntil` still waits for an export that includes its spans, so it can run up to that much longer. It is off by default.
