---
"@vercel/otel": patch
---

Don't record on or end a fetch span a second time when the span was already ended, for example by a parent span processor, before the response or error was handled.
