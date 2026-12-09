import { afterEach, describe, expect, it, vi } from "vitest";
import type { Span } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import { VercelRuntimeSpanExporter } from "./exporter";

const symbol = Symbol.for("@vercel/request-context");

interface ReportedKeyValue {
  key: string;
  value: unknown;
}

interface ReportedList {
  attributes: ReportedKeyValue[];
}

interface ReportedSpan extends ReportedList {
  events: ReportedList[];
  links: ReportedList[];
  status: unknown;
}

interface ReportedPayload {
  resourceSpans: { scopeSpans: { spans: ReportedSpan[] }[] }[];
}

function finishedSpans(build: (span: Span) => void): ReadableSpan[] {
  const memory = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: memory })],
  });
  const span = provider.getTracer("test").startSpan("op", {
    links: [
      {
        context: {
          traceId: "a".repeat(32),
          spanId: "b".repeat(16),
          traceFlags: 1,
        },
        attributes: { ok: "yes", gone: null as unknown as string },
      },
    ],
  });
  build(span);
  span.end();
  return memory.getFinishedSpans();
}

function reportedSpan(spans: ReadableSpan[]): ReportedSpan | undefined {
  const reportSpans = vi.fn<[ReportedPayload], undefined>();
  Object.assign(globalThis, {
    [symbol]: { get: () => ({ telemetry: { reportSpans } }) },
  });
  new VercelRuntimeSpanExporter().export(spans, () => undefined);
  return reportSpans.mock.calls[0]?.[0].resourceSpans[0]?.scopeSpans[0]
    ?.spans[0];
}

const keys = (list: ReportedList | undefined): string[] =>
  list?.attributes.map(({ key }) => key) ?? [];

describe("VercelRuntimeSpanExporter", () => {
  afterEach(() => {
    Object.assign(globalThis, { [symbol]: undefined });
  });

  it("sends events and status.code when they hold their default value", () => {
    const reported = reportedSpan(finishedSpans(() => undefined));

    expect(reported?.events).toEqual([]);
    expect(reported?.status).toEqual({ code: 0 });
  });

  it("drops attributes whose value is null", () => {
    const reported = reportedSpan(
      finishedSpans((span) => {
        span.setAttribute("kept", "v");
        span.setAttribute("gone", null as unknown as string);
      }),
    );

    expect(keys(reported)).toEqual(["kept"]);
    expect(keys(reported?.links[0])).toEqual(["ok"]);
  });

  it("drops null values nested in objects and arrays", () => {
    const reported = reportedSpan(
      finishedSpans((span) => {
        span.setAttribute("user", { id: 1, email: null });
        span.addEvent("ev", { tags: ["x", null] });
      }),
    );

    expect(reported?.attributes).toEqual([
      {
        key: "user",
        value: {
          kvlistValue: { values: [{ key: "id", value: { intValue: 1 } }] },
        },
      },
    ]);
    expect(reported?.events[0]?.attributes).toEqual([
      {
        key: "tags",
        value: { arrayValue: { values: [{ stringValue: "x" }] } },
      },
    ]);
  });

  it("drops byte array attributes", () => {
    const reported = reportedSpan(
      finishedSpans((span) => {
        span.setAttribute("kept", "v");
        span.setAttribute("body", new Uint8Array([1, 2, 3]));
      }),
    );

    expect(keys(reported)).toEqual(["kept"]);
  });
});
