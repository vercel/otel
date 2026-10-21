import * as http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ROOT_CONTEXT,
  context,
  defaultTextMapGetter,
  diag,
  DiagLogLevel,
  logs,
  metrics,
  propagation,
  trace,
} from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import {
  SimpleLogRecordProcessor,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { Configuration } from "./types";
import { Sdk } from "./sdk";

describe("Sdk propagators", () => {
  let sdk: Sdk | undefined;

  afterEach(async () => {
    await sdk?.shutdown();
    sdk = undefined;
    propagation.disable();
    trace.disable();
    context.disable();
  });

  function extractedBaggageEntries(
    propagators: Configuration["propagators"],
    header: string,
  ): number {
    sdk = new Sdk({ propagators, instrumentations: [], spanProcessors: [] });
    sdk.start();
    const extracted = propagation.extract(
      ROOT_CONTEXT,
      { baggage: header },
      defaultTextMapGetter,
    );
    return propagation.getBaggage(extracted)?.getAllEntries().length ?? 0;
  }

  const oversizedHeader = Array.from(
    { length: 5000 },
    (_, i) => `k${i}=v`,
  ).join(",");

  it.each([["auto"], ["baggage"]] as const)(
    "limits inbound baggage entries with the %s propagator",
    (propagator) => {
      expect(extractedBaggageEntries([propagator], oversizedHeader)).toBe(180);
    },
  );
});

describe("Sdk span processors", () => {
  let sdk: Sdk | undefined;

  afterEach(async () => {
    await sdk?.shutdown();
    sdk = undefined;
    propagation.disable();
    trace.disable();
    context.disable();
  });

  it("lets a configured processor's onEnding change attributes before export", () => {
    const redactor: SpanProcessor = {
      onStart: () => undefined,
      onEnding(span) {
        span.setAttribute("secret", "[redacted]");
      },
      onEnd: () => undefined,
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };
    const exporter = new InMemorySpanExporter();
    sdk = new Sdk({
      instrumentations: [],
      spanProcessors: [redactor, new SimpleSpanProcessor({ exporter })],
    });
    sdk.start();
    const span = trace.getTracer("test").startSpan("op");
    span.setAttribute("secret", "hunter2");
    span.end();
    expect(exporter.getFinishedSpans()[0]?.attributes.secret).toBe(
      "[redacted]",
    );
  });
});

describe("Sdk in a Vercel Daemon", () => {
  let server: http.Server | undefined;
  // A fresh path per server, so no kept-alive connection to an earlier
  // server is reused.
  let socketPath = "";

  afterEach(async () => {
    await new Promise((resolve) => {
      server?.close(resolve);
    });
    server = undefined;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    propagation.disable();
    trace.disable();
    context.disable();
  });

  interface ReceivedRequest {
    url?: string;
    contentType?: string;
  }

  async function listenOnDaemonSocket(): Promise<ReceivedRequest[]> {
    socketPath = join(mkdtempSync(join(tmpdir(), "otel-")), "otlp.sock");
    const received: ReceivedRequest[] = [];
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        received.push({
          url: req.url,
          contentType: req.headers["content-type"],
        });
        res.end();
      });
    });
    await new Promise<void>((resolve) => {
      server?.listen(socketPath, resolve);
    });
    return received;
  }

  async function exportOneSpan(): Promise<void> {
    vi.stubEnv("VERCEL_OTEL_SOCKET_PATH", socketPath);
    const sdk = new Sdk({ instrumentations: [] });
    sdk.start();
    trace.getTracer("test").startSpan("work").end();
    await sdk.shutdown();
  }

  it("sends spans as protobuf to VERCEL_OTEL_SOCKET_PATH", async () => {
    const received = await listenOnDaemonSocket();

    await exportOneSpan();

    expect(received).toEqual([
      { url: "/v1/traces", contentType: "application/x-protobuf" },
    ]);
  });

  it("prefers VERCEL_OTEL_SOCKET_PATH over VERCEL_OTEL_ENDPOINTS", async () => {
    const received = await listenOnDaemonSocket();
    vi.stubEnv("VERCEL_OTEL_ENDPOINTS", "1");
    const fetchMock = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal("fetch", fetchMock);

    await exportOneSpan();

    expect(received).toEqual([
      { url: "/v1/traces", contentType: "application/x-protobuf" },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers OTEL_EXPORTER_OTLP_ENDPOINT over VERCEL_OTEL_SOCKET_PATH", async () => {
    const received = await listenOnDaemonSocket();
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318");
    const fetchMock = vi.fn(() => Promise.resolve(new Response()));
    vi.stubGlobal("fetch", fetchMock);

    await exportOneSpan();

    expect(received).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://collector:4318/v1/traces",
      expect.anything(),
    );
  });
});

const MANAGED_PREFIXES = ["OTEL_", "VERCEL_OTEL_"];

describe("Sdk env configuration", () => {
  let active: Sdk | undefined;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of Object.keys(process.env)) {
      if (MANAGED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        savedEnv[key] = process.env[key];
        process.env[key] = "";
      }
    }
  });

  afterEach(async () => {
    await stop();
    for (const key of Object.keys(process.env)) {
      if (MANAGED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        process.env[key] = "";
      }
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
  });

  async function stop(): Promise<void> {
    const sdk = active;
    active = undefined;
    if (sdk) {
      await sdk.shutdown();
    }
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
    diag.disable();
  }

  function start(configuration: ConstructorParameters<typeof Sdk>[0]): {
    spans: ReadableSpan[];
  } {
    const spans: ReadableSpan[] = [];
    const exporter: SpanExporter = {
      export(batch, resultCallback) {
        spans.push(...batch);
        resultCallback({ code: ExportResultCode.SUCCESS });
      },
      shutdown() {
        return Promise.resolve();
      },
      forceFlush() {
        return Promise.resolve();
      },
    };
    active = new Sdk({
      serviceName: "env-test",
      autoDetectResources: false,
      instrumentations: [],
      spanProcessors: [],
      traceExporter: exporter,
      ...configuration,
    });
    active.start();
    return { spans };
  }

  it("truncates span attributes per OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT", async () => {
    process.env.OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT = "5";
    const { spans } = start({});
    const span = trace.getTracer("test").startSpan("op");
    span.setAttribute("k", "abcdefghij");
    span.end();
    await stop();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes.k).toBe("abcde");
  });

  it("falls back to OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT for spans and log records", async () => {
    process.env.OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT = "4";
    const records: ReadableLogRecord[] = [];
    const logExporter: LogRecordExporter = {
      export(batch, resultCallback) {
        records.push(...batch);
        resultCallback({ code: ExportResultCode.SUCCESS });
      },
      shutdown() {
        return Promise.resolve();
      },
      forceFlush() {
        return Promise.resolve();
      },
    };
    const { spans } = start({
      logRecordProcessors: [
        new SimpleLogRecordProcessor({ exporter: logExporter }),
      ],
    });
    const span = trace.getTracer("test").startSpan("op");
    span.setAttribute("k", "abcdefghij");
    span.end();
    logs.getLogger("test").emit({ attributes: { msg: "abcdefghij" } });
    expect(records).toHaveLength(1);
    expect(records[0]?.attributes.msg).toBe("abcd");
    await stop();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes.k).toBe("abcd");
  });

  it("lets configuration.spanLimits win over env, field by field", async () => {
    process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT = "1";
    process.env.OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT = "8";
    const { spans } = start({
      spanLimits: { attributeValueLengthLimit: 3 },
    });
    const span = trace.getTracer("test").startSpan("op");
    span.setAttribute("kept", "abcdef");
    span.setAttribute("dropped", "z");
    span.end();
    await stop();
    expect(spans[0]?.attributes.kept).toBe("abc");
    expect(spans[0]?.attributes.dropped).toBeUndefined();
    expect(spans[0]?.droppedAttributesCount).toBe(1);

    process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT = "1";
    const second = start({
      spanLimits: { attributeCountLimit: undefined },
    });
    const again = trace.getTracer("test").startSpan("op");
    again.setAttribute("first", "a");
    again.setAttribute("second", "b");
    again.end();
    await stop();
    expect(second.spans[0]?.attributes.first).toBe("a");
    expect(second.spans[0]?.attributes.second).toBeUndefined();
    expect(second.spans[0]?.droppedAttributesCount).toBe(1);
  });

  it("exports within OTEL_BSP_SCHEDULE_DELAY without an explicit flush", async () => {
    process.env.OTEL_BSP_SCHEDULE_DELAY = "50";
    let resolveExported: (spans: ReadableSpan[]) => void = () => undefined;
    const exported = new Promise<ReadableSpan[]>((resolve) => {
      resolveExported = resolve;
    });
    const spans: ReadableSpan[] = [];
    const exporter: SpanExporter = {
      export(batch, resultCallback) {
        spans.push(...batch);
        resolveExported(spans);
        resultCallback({ code: ExportResultCode.SUCCESS });
      },
      shutdown() {
        return Promise.resolve();
      },
      forceFlush() {
        return Promise.resolve();
      },
    };
    active = new Sdk({
      serviceName: "env-test",
      autoDetectResources: false,
      instrumentations: [],
      spanProcessors: [],
      traceExporter: exporter,
    });
    active.start();
    const span = trace.getTracer("test").startSpan("op");
    span.end();
    const winner = await Promise.race([
      exported.then(() => "exported" as const),
      new Promise<"timeout">((resolve) => {
        setTimeout(() => resolve("timeout"), 500);
      }),
    ]);
    expect(winner).toBe("exported");
    expect(spans[0]?.name).toBe("op");
  });

  it.each(["abc", "-1", "1.5", "Infinity"])(
    "ignores invalid limit %s and keeps the SDK default",
    async (raw) => {
      process.env.OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT = raw;
      const warnings: string[] = [];
      const ignore = (): void => undefined;
      diag.setLogger(
        {
          verbose: ignore,
          debug: ignore,
          info: ignore,
          warn(...args: unknown[]): void {
            warnings.push(args.map(String).join(" "));
          },
          error: ignore,
        },
        DiagLogLevel.ALL,
      );
      const { spans } = start({});
      const span = trace.getTracer("test").startSpan("op");
      for (let i = 0; i < 129; i += 1) {
        span.setAttribute(`a${i}`, "x");
      }
      span.end();
      await stop();
      expect(warnings.filter((line) => line.includes(raw))).toHaveLength(1);
      const kept = Object.keys(spans[0]?.attributes ?? {}).filter((key) =>
        /^a\d+$/.test(key),
      );
      expect(kept).toHaveLength(128);
      expect(spans[0]?.droppedAttributesCount).toBe(1);
    },
  );
});
