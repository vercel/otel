---
"@vercel/otel": major
---

Add support for OpenTelemetry JS SDK 3.x.

`@vercel/otel` 3.x works with SDK 3.x only. SDK 2.x users stay on `@vercel/otel` 2.x, which is maintained on the `v2.x` branch.

### Requirements

- Node.js `>=22.15.0`, the minimum for SDK 3.x.
- `@opentelemetry/api` `>=1.10.0 <1.11.0`.

### Peer dependency changes

| Package | 2.x | 3.x |
| --- | --- | --- |
| `@opentelemetry/api` | `>=1.9.0 <2.0.0` | `>=1.10.0 <1.11.0` |
| `@opentelemetry/sdk-trace-base` | `>=2.0.0 <3.0.0` | removed, use `@opentelemetry/sdk-trace` |
| `@opentelemetry/sdk-trace` | none | `>=3.0.0 <4.0.0` |
| `@opentelemetry/api-logs` | `>=0.200.0 <0.300.0` | removed, folded into `@opentelemetry/api` |
| `@opentelemetry/sdk-logs` | `>=0.200.0 <0.300.0` | `>=3.0.0 <4.0.0` |
| `@opentelemetry/sdk-metrics` | `>=2.0.0 <3.0.0` | `>=3.0.0 <4.0.0` |
| `@opentelemetry/resources` | `>=2.0.0 <3.0.0` | `>=3.0.0 <4.0.0` |
| `@opentelemetry/instrumentation` | `>=0.200.0 <0.300.0` | `>=0.300.0 <0.400.0` |

```sh
npm uninstall @opentelemetry/sdk-trace-base @opentelemetry/api-logs
npm install @vercel/otel@3 @opentelemetry/api@~1.10.0 @opentelemetry/sdk-trace@^3 \
  @opentelemetry/sdk-logs@^3 @opentelemetry/sdk-metrics@^3 @opentelemetry/resources@^3 \
  @opentelemetry/instrumentation@~0.302.0
```

### Migrating your code

`registerOTel(...)` and every `Configuration` option are unchanged. Only code that builds SDK objects itself needs edits.

Span processors now take an options object.

```ts
// before
import { BatchSpanProcessor, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
new BatchSpanProcessor(exporter);
new SimpleSpanProcessor(exporter);

// after
import { BatchSpanProcessor, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
new BatchSpanProcessor({ exporter });
new SimpleSpanProcessor({ exporter });
```

The logs API is now in `@opentelemetry/api`.

```ts
// before
import { logs } from "@opentelemetry/api-logs";
// after
import { logs } from "@opentelemetry/api";
```

A library that still emits logs through `@opentelemetry/api-logs` 0.2xx does not reach the processors you pass in `logRecordProcessors`. Upgrade it to a release built for `@opentelemetry/api` 1.10.

The types re-exported from `@vercel/otel`, such as `SpanProcessor`, `SpanExporter`, `Sampler`, `IdGenerator` and `SpanLimits`, now come from `@opentelemetry/sdk-trace`.

### Environment variables

SDK 3.x no longer reads these variables itself. `@vercel/otel` reads them and applies them to the tracer provider, logger provider and batch span processors it creates:

- `OTEL_BSP_SCHEDULE_DELAY`, `OTEL_BSP_EXPORT_TIMEOUT`, `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`
- `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT`, `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT`, `OTEL_SPAN_EVENT_COUNT_LIMIT`, `OTEL_SPAN_LINK_COUNT_LIMIT`, `OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT`, `OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT`
- `OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT`, `OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT`
- `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT`, `OTEL_ATTRIBUTE_COUNT_LIMIT`, used as the fallback for the span and log record limits

`spanLimits` in `registerOTel` still overrides the env values, field by field. A value that is not a finite non-negative integer is ignored.

What changed:

- These variables now also apply in the Edge runtime. They had no effect there before.
- They do not apply to a `BatchSpanProcessor` you construct yourself. Pass the options to its constructor.
- `OTEL_BLRP_*` is not read. Configure your `BatchLogRecordProcessor` directly.

### Behavior changes

- `http/protobuf` exports now carry the OTLP `flags` field on spans and links (sampled and remote-parent bits), as `http/json` and spans sent to Vercel already do since 2.2.1. Older collectors ignore it.
- The `http/json` exporter follows proto3 JSON and omits fields that hold their default value: empty `events` and `links`, zero `dropped*Count` fields, and a `status.code` of 0 (`UNSET`). A receiver must treat a missing field as its default. Ids stay hex and timestamps stay decimal-nanosecond strings, as in 2.x.
- Spans sent to Vercel still include `events` and `status.code`. They drop `null` values from span, event, link and resource attributes, including inside objects and arrays. Byte-array attributes are dropped, as in 2.x.
- `OTLPHttpProtoTraceExporter` now uses the upstream `ProtobufTraceSerializer`. The encoding is otherwise unchanged apart from `flags`.
- If spans fail to serialize, the OTLP exporters now report a failed export. Before, they dropped the batch silently.
- The bundled package no longer includes `protobufjs`. Both `dist/node/index.js` and `dist/edge/index.js` are now about 124 KB, down from about 298 KB and 190 KB.
