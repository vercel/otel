import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { DiagLogLevel, diag } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type {
  ReadableSpan,
  Span,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FetchInstrumentation } from "./fetch";

describe("FetchInstrumentation http", () => {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const instrumentation = new FetchInstrumentation();
  instrumentation.setTracerProvider(tracerProvider);

  let server: http.Server;
  let url: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.end("ok");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}/jwks`;
  });

  afterAll(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  beforeEach(() => {
    exporter.reset();
  });

  async function getSpanNames(httpModule: typeof http): Promise<string[]> {
    await new Promise<void>((resolve, reject) => {
      httpModule
        .get(url, (res) => {
          res.resume();
          res.on("end", resolve);
        })
        .on("error", reject);
    });
    await tracerProvider.forceFlush();
    return exporter.getFinishedSpans().map((span) => span.name);
  }

  it("records one span for get", async () => {
    const httpModule = { ...http };
    instrumentation.instrumentHttp(httpModule, "http:");

    expect(await getSpanNames(httpModule)).toEqual([`http GET ${url}`]);
  });

  it("records one span when get calls the exported request", async () => {
    // Mirrors code that patches `http` before instrumentation runs. It wraps
    // `request` and defines `get` as a call to the exported `request`.
    const httpModule = { ...http };
    const nativeRequest = httpModule.request;
    let requests = 0;
    httpModule.request = ((...args: Parameters<typeof http.request>) => {
      requests += 1;
      return nativeRequest(...args);
    }) as typeof http.request;
    httpModule.get = ((...args: Parameters<typeof http.request>) =>
      httpModule.request(...args).end()) as typeof http.get;
    instrumentation.instrumentHttp(httpModule, "http:");

    expect(await getSpanNames(httpModule)).toEqual([`http GET ${url}`]);
    expect(requests).toBe(1);
  });
});

describe("FetchInstrumentation fetch with a span that already ended", () => {
  const started: Span[] = [];
  const endingProcessor: SpanProcessor = {
    onStart: (span) => {
      started.push(span as unknown as Span);
    },
    onEnd: (_span: ReadableSpan) => undefined,
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [endingProcessor],
  });
  const realFetch = globalThis.fetch;
  const warnings: string[] = [];

  beforeAll(() => {
    diag.setLogger(
      {
        warn: (message) => warnings.push(message),
        error: () => undefined,
        info: () => undefined,
        debug: () => undefined,
        verbose: () => undefined,
      },
      DiagLogLevel.WARN,
    );
  });

  afterAll(() => {
    diag.disable();
    globalThis.fetch = realFetch;
  });

  beforeEach(() => {
    started.length = 0;
    warnings.length = 0;
  });

  // A parent span processor can end a pending fetch span before the response
  // or error is handled. The instrumentation must not end it a second time.
  function endStartedSpans(): void {
    for (const span of started) {
      span.end();
    }
  }

  function instrument(
    stub: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  ): void {
    globalThis.fetch = stub as typeof fetch;
    const instrumentation = new FetchInstrumentation();
    instrumentation.setTracerProvider(tracerProvider);
    instrumentation.instrumentFetch();
  }

  it("does not end the span twice for a response without a body", async () => {
    instrument(() => {
      endStartedSpans();
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    await fetch("http://127.0.0.1:1/head", { method: "HEAD" });

    expect(warnings).toEqual([]);
  });

  it("does not end the span twice when the request fails", async () => {
    instrument(() => {
      endStartedSpans();
      return Promise.reject(new TypeError("fetch failed"));
    });

    await expect(fetch("http://127.0.0.1:1/down")).rejects.toThrow(
      "fetch failed",
    );

    expect(warnings).toEqual([]);
  });
});
