import { afterEach, describe, expect, it, vi } from "vitest";
import { diag } from "@opentelemetry/api";
import type { ExportResult } from "@opentelemetry/core";
import { ExportResultCode } from "@opentelemetry/core";
import type { OTLPExporterConfig } from "./config";
import { OTLPFetchExporter, type OtlpEncoding } from "./otlp-exporter-base";

const encoding: OtlpEncoding = {
  contentType: "text/plain",
  serialize: () => new TextEncoder().encode("span"),
};

function createExporter(
  config: OTLPExporterConfig = {},
  serialize: OtlpEncoding["serialize"] = encoding.serialize,
): OTLPFetchExporter {
  return new OTLPFetchExporter(config, { ...encoding, serialize });
}

function exportOnce(exporter: OTLPFetchExporter): Promise<ExportResult> {
  return new Promise((resolve) => {
    exporter.export([], resolve);
  });
}

function stubHangingFetch(): void {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          });
        }),
    ),
  );
}

async function timeoutMessage(
  exporter: OTLPFetchExporter,
): Promise<string | undefined> {
  const pending = exportOnce(exporter);
  await vi.advanceTimersByTimeAsync(2 ** 31);
  return (await pending).error?.message;
}

describe("OTLPFetchExporter", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reports failure when exporting after shutdown", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const exporter = createExporter();
    await exporter.shutdown();

    const result = await exportOnce(exporter);

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports failure when serialization throws", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const exporter = createExporter({}, () => {
      throw new Error("boom");
    });

    const result = await exportOnce(exporter);

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(result.error?.message).toBe("boom");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts requests that exceed timeoutMillis", async () => {
    stubHangingFetch();
    const exporter = createExporter({ timeoutMillis: 1000 });

    const pending = exportOnce(exporter);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;

    expect(result.code).toBe(ExportResultCode.FAILED);
    expect(result.error?.message).toBe("Export timed out after 1000ms");
    await expect(exporter.forceFlush()).resolves.toBeUndefined();
  });

  it.each([0, -1, NaN, Infinity])(
    "falls back to the default timeout when timeoutMillis is %s",
    async (timeoutMillis) => {
      stubHangingFetch();
      const warn = vi.spyOn(diag, "warn");

      const message = await timeoutMessage(createExporter({ timeoutMillis }));

      expect(message).toBe("Export timed out after 10000ms");
      expect(warn).toHaveBeenCalledWith(
        `@vercel/otel: ignoring invalid timeoutMillis: ${timeoutMillis}`,
      );
    },
  );

  it("clamps timeoutMillis to the largest delay setTimeout supports", async () => {
    stubHangingFetch();

    const message = await timeoutMessage(
      createExporter({ timeoutMillis: 2 ** 31 }),
    );

    expect(message).toBe(`Export timed out after ${2 ** 31 - 1}ms`);
  });

  it("reads the timeout from OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", async () => {
    stubHangingFetch();
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", "250");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TIMEOUT", "500");

    const message = await timeoutMessage(createExporter());

    expect(message).toBe("Export timed out after 250ms");
  });

  it("falls through an invalid OTEL_EXPORTER_OTLP_TRACES_TIMEOUT to OTEL_EXPORTER_OTLP_TIMEOUT", async () => {
    stubHangingFetch();
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", "abc");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TIMEOUT", "20");
    const warn = vi.spyOn(diag, "warn");

    const message = await timeoutMessage(createExporter());

    expect(message).toBe("Export timed out after 20ms");
    expect(warn).toHaveBeenCalledWith(
      "@vercel/otel: ignoring invalid OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: abc",
    );
  });

  it("prefers a valid timeoutMillis over the environment", async () => {
    stubHangingFetch();
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", "250");

    const message = await timeoutMessage(
      createExporter({ timeoutMillis: 40 }),
    );

    expect(message).toBe("Export timed out after 40ms");
  });
});
