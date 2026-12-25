import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { DiagLogLevel, context, diag } from "@opentelemetry/api";
import type { Attributes } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CompositeSpanProcessor } from "../processor/composite-span-processor";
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

describe("FetchInstrumentation spans ended by their root span", () => {
  const exporter = new InMemorySpanExporter();
  // The composite processor ends the spans that are still open when their
  // root span ends.
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [
      new CompositeSpanProcessor(
        [new SimpleSpanProcessor(exporter)],
        undefined,
      ),
    ],
  });
  const tracer = tracerProvider.getTracer("test");
  const instrumentation = new FetchInstrumentation();
  instrumentation.setTracerProvider(tracerProvider);
  const httpModule = { ...http };

  // Warnings and errors that the OpenTelemetry SDK reports, such as "Cannot
  // execute the operation on ended Span".
  const diagnostics: string[] = [];

  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    const collect = (message: string): void => {
      diagnostics.push(message);
    };
    const ignore = (): void => undefined;
    diag.setLogger(
      {
        error: collect,
        warn: collect,
        info: ignore,
        debug: ignore,
        verbose: ignore,
      },
      { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true },
    );
    instrumentation.instrumentFetch();
    instrumentation.instrumentHttp(httpModule, "http:");

    server = http.createServer((req, res) => {
      if (req.url === "/empty") {
        res.writeHead(204).end();
      } else {
        res.end("ok");
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    instrumentation.disable();
    diag.disable();
    context.disable();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  });

  beforeEach(() => {
    exporter.reset();
    diagnostics.length = 0;
  });

  function httpGet(url: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      httpModule
        .get(url, (res) => {
          res.resume();
          res.on("end", resolve);
        })
        .on("error", reject);
    });
  }

  function getSpanAttributes(name: string): Attributes | undefined {
    return exporter.getFinishedSpans().find((span) => span.name === name)
      ?.attributes;
  }

  it.each([
    ["with a body", "/ok"],
    ["without a body", "/empty"],
  ])(
    "does not write to an ended fetch span for a response %s",
    async (_, path) => {
      const res = await tracer.startActiveSpan("root", (root) => {
        const pending = fetch(`${origin}${path}`);
        // The root span ends before the response arrives.
        root.end();
        return pending;
      });
      await res.text();

      expect(diagnostics).toEqual([]);
    },
  );

  it("does not write to an ended fetch span when the fetch fails", async () => {
    const controller = new AbortController();
    const pending = tracer.startActiveSpan("root", (root) => {
      const promise = fetch(`${origin}/ok`, { signal: controller.signal });
      root.end();
      return promise;
    });
    controller.abort();
    await expect(pending).rejects.toThrow();

    expect(diagnostics).toEqual([]);
  });

  it("does not write to an ended http span", async () => {
    await tracer.startActiveSpan("root", (root) => {
      const pending = httpGet(`${origin}/ok`);
      root.end();
      return pending;
    });

    expect(diagnostics).toEqual([]);
  });

  it("records the response on a fetch span that is still open", async () => {
    await tracer.startActiveSpan("root", async (root) => {
      const res = await fetch(`${origin}/ok`);
      await res.text();
      root.end();
    });

    const attributes = getSpanAttributes(`fetch GET ${origin}/ok`);
    expect(attributes?.["http.status_code"]).toBe(200);
    expect(attributes?.["http.response_time"]).toBeTypeOf("number");
    expect(diagnostics).toEqual([]);
  });

  it("records the response on an http span that is still open", async () => {
    await tracer.startActiveSpan("root", async (root) => {
      await httpGet(`${origin}/ok`);
      root.end();
    });

    const attributes = getSpanAttributes(`http GET ${origin}/ok`);
    expect(attributes?.["http.status_code"]).toBe(200);
    expect(attributes?.["http.response_time"]).toBeTypeOf("number");
    expect(diagnostics).toEqual([]);
  });
});
