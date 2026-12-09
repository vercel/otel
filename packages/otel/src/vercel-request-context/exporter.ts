import { diag } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { getVercelRequestContext } from "./api";

export class VercelRuntimeSpanExporter implements SpanExporter {
  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    const context = getVercelRequestContext();
    if (!context?.telemetry) {
      diag.warn("@vercel/otel: no telemetry context found");
      resultCallback({ code: ExportResultCode.SUCCESS, error: undefined });
      return;
    }

    try {
      const serializedData = JsonTraceSerializer.serializeRequest(spans);

      if (!serializedData) {
        throw new Error("Failed to serialize spans");
      }
      const data = JSON.parse(
        new TextDecoder().decode(serializedData),
      ) as RuntimePayload;

      context.telemetry.reportSpans(withRuntimeDefaults(data));
      resultCallback({ code: ExportResultCode.SUCCESS, error: undefined });
    } catch (e) {
      resultCallback({
        code: ExportResultCode.FAILED,
        error: e instanceof Error ? e : new Error(String(e)),
      });
    }
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush?(): Promise<void> {
    return Promise.resolve();
  }
}

interface RuntimeAnyValue {
  arrayValue?: { values: RuntimeAnyValue[] };
  kvlistValue?: { values: RuntimeKeyValue[] };
  bytesValue?: string;
}

interface RuntimeKeyValue {
  key: string;
  value: RuntimeAnyValue;
}

interface RuntimeSpan {
  attributes?: RuntimeKeyValue[];
  events?: { attributes?: RuntimeKeyValue[] }[];
  links?: { attributes?: RuntimeKeyValue[] }[];
  status?: { code?: number; message?: string };
}

interface RuntimePayload {
  resourceSpans?: {
    resource?: { attributes?: RuntimeKeyValue[] };
    scopeSpans?: { spans?: RuntimeSpan[] }[];
  }[];
}

/**
 * OTLP/JSON omits default values, but the Vercel runtime's decoder requires
 * `events` and `status.code`. It also rejects `{}` (a `null` value, at any
 * depth) and `bytesValue`.
 */
function withRuntimeDefaults(data: RuntimePayload): RuntimePayload {
  for (const resourceSpans of data.resourceSpans ?? []) {
    if (resourceSpans.resource) {
      resourceSpans.resource.attributes = withoutEmptyValues(
        resourceSpans.resource.attributes,
      );
    }
    for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
      for (const span of scopeSpans.spans ?? []) {
        span.attributes = withoutEmptyValues(span.attributes);
        span.events = (span.events ?? []).map((event) => ({
          ...event,
          attributes: withoutEmptyValues(event.attributes),
        }));
        span.links = span.links?.map((link) => ({
          ...link,
          attributes: withoutEmptyValues(link.attributes),
        }));
        span.status = { ...span.status, code: span.status?.code ?? 0 };
      }
    }
  }
  return data;
}

function withoutEmptyValues(
  attributes: RuntimeKeyValue[] | undefined,
): RuntimeKeyValue[] {
  return (attributes ?? []).flatMap(({ key, value }) => {
    const runtimeValue = toRuntimeValue(value);
    return runtimeValue ? [{ key, value: runtimeValue }] : [];
  });
}

function toRuntimeValue(value: RuntimeAnyValue): RuntimeAnyValue | undefined {
  if (Object.keys(value).length === 0 || value.bytesValue !== undefined) {
    return undefined;
  }
  if (value.arrayValue) {
    return {
      arrayValue: {
        values: value.arrayValue.values.flatMap(
          (item) => toRuntimeValue(item) ?? [],
        ),
      },
    };
  }
  if (value.kvlistValue) {
    return {
      kvlistValue: { values: withoutEmptyValues(value.kvlistValue.values) },
    };
  }
  return value;
}
