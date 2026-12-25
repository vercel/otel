---
"@vercel/otel": patch
---

The `fetch` and `node:http` instrumentations no longer write to a span that ended with its root span, which logged `Cannot execute the operation on ended Span` warnings for each request that outlived its root span when `OTEL_LOG_LEVEL` was `warn` or more verbose.
