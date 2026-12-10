import * as http from "node:http";
import type { AddressInfo } from "node:net";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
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
    expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({
      "server.address": "127.0.0.1",
      "server.port": (server.address() as AddressInfo).port,
      "net.peer.name": "127.0.0.1",
      "net.peer.port": String((server.address() as AddressInfo).port),
    });
  });

  it.each([
    ["https://example.test/path", "example.test", 443],
    ["http://example.test/path", "example.test", 80],
    ["https://example.test:8443/path", "example.test", 8443],
    ["http://[::1]:8443/path", "::1", 8443],
  ] as const)(
    "records the server address and port for %s",
    async (input, address, port) => {
      vi.stubGlobal("fetch", () => Promise.resolve(new Response(null)));
      vi.stubEnv("NEXT_OTEL_FETCH_DISABLED", "1");
      try {
        instrumentation.instrumentFetch();
        await fetch(input);
        expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({
          "server.address": address,
          "server.port": port,
          "net.peer.name": new URL(input).hostname,
          "net.peer.port": String(port),
        });
      } finally {
        instrumentation.disable();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    },
  );

  it("records the destination from URL and request options", async () => {
    const httpModule = { ...http };
    instrumentation.instrumentHttp(httpModule, "http:");
    const port = (server.address() as AddressInfo).port;
    const input = "http://localhost:1/jwks";
    await new Promise<void>((resolve, reject) => {
      httpModule
        .get(input, { hostname: "127.0.0.1", port }, (res) => {
          res.resume();
          res.on("end", resolve);
        })
        .on("error", reject);
    });
    expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({
      "server.address": "127.0.0.1",
      "server.port": port,
      "net.peer.name": "localhost",
      "net.peer.port": "1",
    });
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
