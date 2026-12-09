import { diag } from "@opentelemetry/api";
import type { ExportResult } from "@opentelemetry/core";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { getStringFromEnv } from "../utils/env-parser";
import { toTimeoutMillis } from "../util/timeout";
import type { OTLPExporterConfig } from "./config";
import { postToSocket } from "./unix-socket";

const DEFAULT_COLLECTOR_URL = "http://localhost:4318/v1/traces";
const DEFAULT_TIMEOUT_MILLIS = 10_000;

/** @internal */
export interface OtlpEncoding {
  readonly contentType: string;
  readonly headers?: Record<string, string>;
  serialize: (spans: ReadableSpan[]) => Uint8Array | undefined;
}

/** @internal */
export class OTLPFetchExporter {
  private readonly url: string;
  private readonly headers: Record<string, unknown> | undefined;
  private readonly socketPath: string | undefined;
  private readonly timeoutMillis: number;
  private isShutdown = false;
  private readonly sending = new Set<Promise<void>>();

  constructor(
    config: OTLPExporterConfig,
    private readonly encoding: OtlpEncoding,
  ) {
    this.url = config.url || DEFAULT_COLLECTOR_URL;
    this.headers = config.headers;
    this.socketPath = config.socketPath;
    this.timeoutMillis =
      toTimeoutMillis(config.timeoutMillis, "timeoutMillis") ??
      timeoutMillisFromEnv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT") ??
      timeoutMillisFromEnv("OTEL_EXPORTER_OTLP_TIMEOUT") ??
      DEFAULT_TIMEOUT_MILLIS;
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    if (this.isShutdown) {
      diag.debug(
        "@vercel/otel/otlp: Shutdown already started. Cannot send objects",
      );
      resultCallback({
        code: 1,
        error: new Error("Exporter has been shut down"),
      });
      return;
    }

    let body: Uint8Array | undefined;
    try {
      body = this.encoding.serialize(spans);
    } catch (e) {
      diag.warn("@vercel/otel/otlp: failed to serialize spans", e);
      resultCallback({
        code: 1,
        error: e instanceof Error ? e : new Error(String(e)),
      });
      return;
    }
    if (!body) {
      resultCallback({
        code: 1,
        error: new Error("@vercel/otel/otlp: failed to serialize spans"),
      });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(
        new Error(`Export timed out after ${this.timeoutMillis}ms`),
      );
    }, this.timeoutMillis);

    const requestHeaders = {
      ...(this.headers as Record<string, string> | undefined),
      ...this.encoding.headers,
      "Content-Type": this.encoding.contentType,
      "User-Agent": "OTel-OTLP-Exporter-JavaScript/0.46.0",
    };
    const request = this.socketPath
      ? postToSocket(
          this.socketPath,
          this.url,
          body,
          requestHeaders,
          controller.signal,
        )
      : fetch(this.url, {
          method: "POST",
          body: body as BodyInit,
          headers: requestHeaders,
          signal: controller.signal,
          // @ts-expect-error - this handles a Next.js specific issue
          next: { internal: true },
        }).then((res) => {
          void res.arrayBuffer().catch(() => undefined);
          return res.status;
        });

    const promise = request
      .then((status) => {
        diag.debug("@vercel/otel/otlp: onSuccess", status);
        resultCallback({ code: 0 });
      })
      .catch((err: unknown) => {
        diag.error("@vercel/otel/otlp: onError", err);
        resultCallback({
          code: 1,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      })
      .finally(() => {
        clearTimeout(timer);
        this.sending.delete(promise);
      });
    this.sending.add(promise);
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.sending);
  }

  async shutdown(): Promise<void> {
    this.isShutdown = true;
    await this.forceFlush();
  }
}

function timeoutMillisFromEnv(key: string): number | undefined {
  return toTimeoutMillis(getStringFromEnv(key), key);
}
