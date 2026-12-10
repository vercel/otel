---
"@vercel/otel": patch
---

Record `server.address` and numeric `server.port` on outgoing HTTP and HTTPS spans from fetch and Node's HTTP clients. Use the protocol's default port when the URL omits it, including for the existing `net.peer.port` attribute.
