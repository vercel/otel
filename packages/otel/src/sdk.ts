import type { ContextManager, TextMapPropagator } from "@opentelemetry/api";
import type { Instrumentation } from "@opentelemetry/instrumentation";
import type { ResourceDetectionConfig } from "@opentelemetry/resources";
import type {
  BatchSpanProcessorOptions,
  Sampler,
  SpanExporter,
  SpanLimits,
  SpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  BatchSpanProcessor,
  RandomIdGenerator,
} from "@opentelemetry/sdk-trace";
import {
  metrics,
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  trace,
  propagation,
  context,
  logs,
} from "@opentelemetry/api";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import {
  detectResources,
  envDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { LoggerProvider, type LogRecordLimits } from "@opentelemetry/sdk-logs";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  parseKeyPairsIntoRecord,
} from "@opentelemetry/core";
import { CompositeSpanProcessor } from "./processor/composite-span-processor";
import { OTLPHttpJsonTraceExporter } from "./exporters/exporter-trace-otlp-http-fetch";
import { OTLPHttpProtoTraceExporter } from "./exporters/exporter-trace-otlp-proto-fetch";
import { getDefaultResourceAttributes } from "./util/attributes";
import type {
  Configuration,
  InstrumentationConfiguration,
  InstrumentationOptionOrName,
  PropagatorOrName,
  SampleOrName,
  SpanProcessorOrName,
} from "./types";
import { FetchInstrumentation } from "./instrumentations/fetch";
import { W3CTraceContextPropagator } from "./propagators/w3c-tracecontext-propagator";
import { W3CBaggagePropagator } from "./propagators/w3c-baggage-propagator";
import { VercelRuntimePropagator } from "./vercel-request-context/propagator";
import { VercelRuntimeSpanExporter } from "./vercel-request-context/exporter";
import {
  getNumberFromEnv,
  getStringFromEnv,
  getStringListFromEnv,
} from "./utils/env-parser";
import { FilterWhenDrainedSpanProcessor } from "./processor/filter-when-drained-span-processor";

interface Env {
  OTEL_SDK_DISABLED?: string;
  OTEL_SERVICE_NAME?: string;
  OTEL_PROPAGATORS?: string[];
  OTEL_TRACES_SAMPLER?: string;
  OTEL_TRACES_SAMPLER_ARG?: string;
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_HEADERS?: string;
  OTEL_EXPORTER_OTLP_TRACES_HEADERS?: string;
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL?: string;
  OTEL_EXPORTER_OTLP_PROTOCOL?: string;
  VERCEL_OTEL_SOCKET_PATH?: string;
  spanLimits: SpanLimits;
  logRecordLimits: LogRecordLimits;
  batchSpanProcessor: Pick<
    BatchSpanProcessorOptions,
    | "maxExportBatchSize"
    | "maxQueueSize"
    | "scheduledDelayMillis"
    | "exportTimeoutMillis"
  >;
}

const logLevelMap: Record<string, DiagLogLevel> = {
  ALL: DiagLogLevel.ALL,
  VERBOSE: DiagLogLevel.VERBOSE,
  DEBUG: DiagLogLevel.DEBUG,
  INFO: DiagLogLevel.INFO,
  WARN: DiagLogLevel.WARN,
  ERROR: DiagLogLevel.ERROR,
  NONE: DiagLogLevel.NONE,
};

export class Sdk {
  private contextManager: ContextManager | undefined;
  private tracerProvider: TracerProvider | undefined;
  private loggerProvider: LoggerProvider | undefined;
  private meterProvider: MeterProvider | undefined;
  private disableInstrumentations: (() => void) | undefined;

  public constructor(private configuration: Configuration = {}) {}

  public start(): void {
    // Default is INFO, use environment without defaults to check
    // if the user originally set the environment variable.
    if (process.env.OTEL_LOG_LEVEL) {
      diag.setLogger(new DiagConsoleLogger(), {
        logLevel: logLevelMap[process.env.OTEL_LOG_LEVEL.toUpperCase()],
      });
    }

    const env = getEnv();
    const configuration = this.configuration;
    const runtime = process.env.NEXT_RUNTIME || "nodejs";

    const disabled = Boolean(env.OTEL_SDK_DISABLED);

    if (disabled) {
      return;
    }

    const idGenerator = configuration.idGenerator ?? new RandomIdGenerator();

    this.contextManager = setupContextManager(configuration.contextManager);

    const serviceName =
      env.OTEL_SERVICE_NAME || configuration.serviceName || "app";
    let resource = resourceFromAttributes(
      getDefaultResourceAttributes({
        attributes: configuration.attributes,
        runtime,
        serviceName,
      }),
    );
    const resourceDetectors = configuration.resourceDetectors ?? [envDetector];
    const autoDetectResources = configuration.autoDetectResources ?? true;
    if (autoDetectResources) {
      const internalConfig: ResourceDetectionConfig = {
        detectors: resourceDetectors,
      };
      const detectedResource = detectResources(internalConfig);
      // Let async resource detection happen in background - don't wait for it
      resource = resource.merge(detectedResource);
    }

    const propagators = parsePropagators(
      configuration.propagators,
      configuration,
      env,
    );
    const traceSampler = parseSampler(configuration.traceSampler, env);
    const spanProcessors = parseSpanProcessor(
      configuration.spanProcessors,
      configuration,
      env,
    );
    if (spanProcessors.length === 0) {
      diag.warn(
        "@vercel/otel: No span processors configured. No spans will be exported.",
      );
    }
    const spanLimits = mergeDefined(env.spanLimits, configuration.spanLimits);
    const tracerProvider = new TracerProvider({
      resource,
      idGenerator,
      sampler: traceSampler,
      spanLimits,
      spanProcessors: [
        new CompositeSpanProcessor(
          spanProcessors,
          configuration.attributesFromHeaders,
          configuration.flushTimeoutMillis,
        ),
      ],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    propagation.setGlobalPropagator(new CompositePropagator({ propagators }));
    this.tracerProvider = tracerProvider;

    if (configuration.logRecordProcessors) {
      const loggerProvider = new LoggerProvider({
        resource,
        logRecordLimits: env.logRecordLimits,
        processors: configuration.logRecordProcessors,
      });

      this.loggerProvider = loggerProvider;
      logs.setGlobalLoggerProvider(loggerProvider);
    }

    if (configuration.metricReaders || configuration.views) {
      const meterProvider = new MeterProvider({
        resource,
        views: configuration.views ?? [],
        readers: configuration.metricReaders ?? [],
      });
      metrics.setGlobalMeterProvider(meterProvider);
      this.meterProvider = meterProvider;
    }

    const instrumentations = parseInstrumentations(
      configuration.instrumentations,
      configuration.instrumentationConfig,
    );
    this.disableInstrumentations = registerInstrumentations({
      instrumentations,
    });

    diag.info("@vercel/otel: started", serviceName, runtime);
  }

  public async shutdown(): Promise<void> {
    const promises: Promise<unknown>[] = [];

    if (this.tracerProvider) {
      promises.push(this.tracerProvider.shutdown());
    }
    if (this.loggerProvider) {
      promises.push(this.loggerProvider.shutdown());
    }
    if (this.meterProvider) {
      promises.push(this.meterProvider.shutdown());
    }

    diag.info(
      "@vercel/otel: shutting down",
      promises.length,
      process.env.NEXT_RUNTIME,
    );

    await Promise.all(promises);

    if (this.contextManager) {
      this.contextManager.disable();
    }
    const { disableInstrumentations } = this;
    if (disableInstrumentations) {
      disableInstrumentations();
    }
  }
}

function getEnv(): Env {
  return {
    OTEL_SDK_DISABLED: getStringFromEnv("OTEL_SDK_DISABLED"),
    OTEL_SERVICE_NAME: getStringFromEnv("OTEL_SERVICE_NAME"),
    OTEL_PROPAGATORS: getStringListFromEnv("OTEL_PROPAGATORS"),
    OTEL_TRACES_SAMPLER: getStringFromEnv("OTEL_TRACES_SAMPLER"),
    OTEL_TRACES_SAMPLER_ARG: getStringFromEnv("OTEL_TRACES_SAMPLER_ARG"),
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: getStringFromEnv(
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    ),
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: getStringFromEnv(
      "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
    ),
    OTEL_EXPORTER_OTLP_PROTOCOL: getStringFromEnv(
      "OTEL_EXPORTER_OTLP_PROTOCOL",
    ),
    OTEL_EXPORTER_OTLP_ENDPOINT: getStringFromEnv(
      "OTEL_EXPORTER_OTLP_ENDPOINT",
    ),
    OTEL_EXPORTER_OTLP_HEADERS: getStringFromEnv("OTEL_EXPORTER_OTLP_HEADERS"),
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: getStringFromEnv(
      "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
    ),
    VERCEL_OTEL_SOCKET_PATH: getStringFromEnv("VERCEL_OTEL_SOCKET_PATH"),
    spanLimits: {
      attributeValueLengthLimit:
        getNumberFromEnv("OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT") ??
        getNumberFromEnv("OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT"),
      attributeCountLimit:
        getNumberFromEnv("OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT") ??
        getNumberFromEnv("OTEL_ATTRIBUTE_COUNT_LIMIT"),
      linkCountLimit: getNumberFromEnv("OTEL_SPAN_LINK_COUNT_LIMIT"),
      eventCountLimit: getNumberFromEnv("OTEL_SPAN_EVENT_COUNT_LIMIT"),
      attributePerEventCountLimit: getNumberFromEnv(
        "OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT",
      ),
      attributePerLinkCountLimit: getNumberFromEnv(
        "OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT",
      ),
    },
    logRecordLimits: {
      attributeValueLengthLimit:
        getNumberFromEnv("OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT") ??
        getNumberFromEnv("OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT"),
      attributeCountLimit:
        getNumberFromEnv("OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT") ??
        getNumberFromEnv("OTEL_ATTRIBUTE_COUNT_LIMIT"),
    },
    batchSpanProcessor: {
      maxExportBatchSize: getNumberFromEnv("OTEL_BSP_MAX_EXPORT_BATCH_SIZE"),
      maxQueueSize: getNumberFromEnv("OTEL_BSP_MAX_QUEUE_SIZE"),
      scheduledDelayMillis: getNumberFromEnv("OTEL_BSP_SCHEDULE_DELAY"),
      exportTimeoutMillis: getNumberFromEnv("OTEL_BSP_EXPORT_TIMEOUT"),
    },
  };
}

function mergeDefined<T extends object>(base: T, override: T | undefined): T {
  const merged = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

function parseInstrumentations(
  arg: InstrumentationOptionOrName[] | undefined,
  instrumentationConfig: InstrumentationConfiguration | undefined,
): Instrumentation[] {
  return (arg ?? ["auto"])
    .map((instrumentationOrName) => {
      if (instrumentationOrName === "auto") {
        diag.debug(
          "@vercel/otel: Configure instrumentations: fetch",
          instrumentationConfig?.fetch,
        );
        return [new FetchInstrumentation(instrumentationConfig?.fetch)];
      }
      if (instrumentationOrName === "fetch") {
        diag.debug(
          "@vercel/otel: Configure instrumentations: fetch",
          instrumentationConfig?.fetch,
        );
        return new FetchInstrumentation(instrumentationConfig?.fetch);
      }
      return instrumentationOrName;
    })
    .flat();
}

function parsePropagators(
  arg: PropagatorOrName[] | undefined,
  configuration: Configuration,
  env: Env,
): TextMapPropagator[] {
  const envPropagators =
    process.env.OTEL_PROPAGATORS &&
    env.OTEL_PROPAGATORS &&
    env.OTEL_PROPAGATORS.length > 0
      ? env.OTEL_PROPAGATORS
      : undefined;
  return (arg ?? envPropagators ?? ["auto"])
    .map((propagatorOrName) => {
      if (propagatorOrName === "none") {
        return [];
      }
      if (propagatorOrName === "auto") {
        const autoList: { name: string; propagator: TextMapPropagator }[] = [];
        autoList.push({
          name: "tracecontext",
          propagator: new W3CTraceContextPropagator(),
        });
        autoList.push({
          name: "baggage",
          propagator: new W3CBaggagePropagator(),
        });
        autoList.push({
          name: "vercel-runtime",
          propagator: new VercelRuntimePropagator(),
        });

        diag.debug(
          `@vercel/otel: Configure propagators: ${autoList
            .map((i) => i.name)
            .join(", ")}`,
        );
        return autoList.map((i) => i.propagator);
      }
      if (propagatorOrName === "tracecontext") {
        diag.debug("@vercel/otel: Configure propagator: tracecontext");
        return new W3CTraceContextPropagator();
      }
      if (propagatorOrName === "baggage") {
        diag.debug("@vercel/otel: Configure propagator: baggage");
        return new W3CBaggagePropagator();
      }
      if (typeof propagatorOrName === "string") {
        throw new Error(`Unknown propagator: "${propagatorOrName}"`);
      }
      return propagatorOrName;
    })
    .flat();
}

const FALLBACK_OTEL_TRACES_SAMPLER = "always_on";
const DEFAULT_RATIO = 1;

/**
 * The code below is borrowed from the https://github.com/open-telemetry/opentelemetry-js/blob/b6e532bf52c9553e51aa6d3375e85f0dd9bd67c1/packages/opentelemetry-sdk-trace-base/src/config.ts#L64
 * bacause, unfortunately, OpenTelemetry API doesn't export it directly.
 */
function parseSampler(arg: SampleOrName | undefined, env: Env): Sampler {
  if (arg && typeof arg !== "string") {
    return arg;
  }

  const name =
    arg && arg !== "auto"
      ? arg
      : env.OTEL_TRACES_SAMPLER || FALLBACK_OTEL_TRACES_SAMPLER;
  diag.debug("@vercel/otel: Configure sampler: ", name);
  switch (name) {
    case "always_on":
      return new AlwaysOnSampler();
    case "always_off":
      return new AlwaysOffSampler();
    case "parentbased_always_on":
      return new ParentBasedSampler({
        root: new AlwaysOnSampler(),
      });
    case "parentbased_always_off":
      return new ParentBasedSampler({
        root: new AlwaysOffSampler(),
      });
    case "traceidratio":
      return new TraceIdRatioBasedSampler(getSamplerProbabilityFromEnv(env));
    case "parentbased_traceidratio":
      return new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(getSamplerProbabilityFromEnv(env)),
      });
    default:
      diag.error(
        `@vercel/otel: OTEL_TRACES_SAMPLER value "${String(
          env.OTEL_TRACES_SAMPLER,
        )} invalid, defaulting to ${FALLBACK_OTEL_TRACES_SAMPLER}".`,
      );
      return new AlwaysOnSampler();
  }
}

function getSamplerProbabilityFromEnv(env: Env): number {
  if (
    env.OTEL_TRACES_SAMPLER_ARG === undefined ||
    env.OTEL_TRACES_SAMPLER_ARG === ""
  ) {
    diag.error(
      `@vercel/otel: OTEL_TRACES_SAMPLER_ARG is blank, defaulting to ${DEFAULT_RATIO}.`,
    );
    return DEFAULT_RATIO;
  }

  diag.debug(
    "@vercel/otel: Configure sampler probability: ",
    env.OTEL_TRACES_SAMPLER_ARG,
  );
  const probability = Number(env.OTEL_TRACES_SAMPLER_ARG);

  if (isNaN(probability)) {
    diag.error(
      `@vercel/otel: OTEL_TRACES_SAMPLER_ARG=${env.OTEL_TRACES_SAMPLER_ARG} was given, but it is invalid, defaulting to ${DEFAULT_RATIO}.`,
    );
    return DEFAULT_RATIO;
  }

  if (probability < 0 || probability > 1) {
    diag.error(
      `@vercel/otel: OTEL_TRACES_SAMPLER_ARG=${env.OTEL_TRACES_SAMPLER_ARG} was given, but it is out of range ([0..1]), defaulting to ${DEFAULT_RATIO}.`,
    );
    return DEFAULT_RATIO;
  }

  return probability;
}

function parseSpanProcessor(
  arg: SpanProcessorOrName[] | undefined,
  configuration: Configuration,
  env: Env,
): SpanProcessor[] {
  return [
    ...(arg ?? ["auto"])
      .flatMap((spanProcessorOrName) => {
        if (spanProcessorOrName === "auto") {
          const processors: SpanProcessor[] = [
            new BatchSpanProcessor({
              ...env.batchSpanProcessor,
              exporter: new VercelRuntimeSpanExporter(),
            }),
          ];

          // In a Vercel Daemon, the controller receives OTLP on a Unix socket.
          // Checked before `VERCEL_OTEL_ENDPOINTS`: daemons inherit their
          // deployment's env, but have no collector to send to.
          if (
            env.VERCEL_OTEL_SOCKET_PATH &&
            (!configuration.traceExporter ||
              configuration.traceExporter === "auto") &&
            !env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT &&
            !env.OTEL_EXPORTER_OTLP_ENDPOINT
          ) {
            diag.debug(
              "@vercel/otel: Configure OTLP socket: ",
              env.VERCEL_OTEL_SOCKET_PATH,
            );
            processors.push(
              new FilterWhenDrainedSpanProcessor(
                new BatchSpanProcessor({
                  ...env.batchSpanProcessor,
                  exporter: new OTLPHttpProtoTraceExporter({
                    url: "http://localhost/v1/traces",
                    socketPath: env.VERCEL_OTEL_SOCKET_PATH,
                  }),
                }),
              ),
            );
          } else if (process.env.VERCEL_OTEL_ENDPOINTS) {
            // OTEL collector is configured on 4318 port.
            const port = process.env.VERCEL_OTEL_ENDPOINTS_PORT || "4318";
            // It's important to use x-protobuf here because the Vercel collector
            // doesn't correctly process `TimeUnixNano{low, high}` encoding.
            const protocol =
              process.env.VERCEL_OTEL_ENDPOINTS_PROTOCOL || "http/protobuf";
            diag.debug(
              "@vercel/otel: Configure vercel otel collector on port: ",
              port,
              protocol,
            );
            const config = {
              url: `http://localhost:${port}/v1/traces`,
              headers: {},
            };
            const exporter =
              protocol === "http/protobuf"
                ? new OTLPHttpProtoTraceExporter(config)
                : new OTLPHttpJsonTraceExporter(config);

            processors.push(
              new FilterWhenDrainedSpanProcessor(
                new BatchSpanProcessor({ ...env.batchSpanProcessor, exporter }),
              ),
            );
          }

          // Consider going throw `VERCEL_OTEL_ENDPOINTS` (otel collector) for OTLP.
          else if (
            !configuration.traceExporter ||
            configuration.traceExporter === "auto" ||
            env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
            env.OTEL_EXPORTER_OTLP_ENDPOINT
          ) {
            processors.push(
              new FilterWhenDrainedSpanProcessor(
                new BatchSpanProcessor({
                  ...env.batchSpanProcessor,
                  exporter: parseTraceExporter(env),
                }),
              ),
            );
          }

          return processors;
        }
        return spanProcessorOrName;
      })
      .filter(isNotNull),
    ...(configuration.traceExporter && configuration.traceExporter !== "auto"
      ? [
          new BatchSpanProcessor({
            ...env.batchSpanProcessor,
            exporter: configuration.traceExporter,
          }),
        ]
      : []),
  ];
}

/**
 * This code is moved from the https://github.com/open-telemetry/opentelemetry-js/blob/00e78efd840d3f49d9d4b025a9965e8d3f2913ad/experimental/packages/opentelemetry-sdk-node/src/TracerProviderWithEnvExporter.ts#L41
 * due to the https://github.com/open-telemetry/opentelemetry-js/issues/4212
 */
function parseTraceExporter(env: Env): SpanExporter {
  const protocol =
    env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ??
    env.OTEL_EXPORTER_OTLP_PROTOCOL ??
    "http/protobuf";
  const url = buildExporterUrlFromEnv(env);
  const headers = {
    ...(env.OTEL_EXPORTER_OTLP_HEADERS
      ? parseKeyPairsIntoRecord(env.OTEL_EXPORTER_OTLP_HEADERS)
      : {}),
    ...(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS
      ? parseKeyPairsIntoRecord(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS)
      : {}),
  };
  diag.debug(
    "@vercel/otel: Configure trace exporter: ",
    protocol,
    url,
    `headers: ${Object.keys(headers).join(",") || "<none>"}`,
  );
  switch (protocol) {
    case "http/json":
      return new OTLPHttpJsonTraceExporter({ url, headers });
    case "http/protobuf":
      return new OTLPHttpProtoTraceExporter({ url, headers });
    default:
      // "grpc" protocol is not supported in Edge.
      diag.warn(
        `@vercel/otel: Unsupported OTLP traces protocol: ${protocol}. Using http/protobuf.`,
      );
      return new OTLPHttpProtoTraceExporter();
  }
}

const DEFAULT_COLLECTOR_RESOURCE_PATH = "v1/traces";
const DEFAULT_COLLECTOR_URL = `http://localhost:4318/${DEFAULT_COLLECTOR_RESOURCE_PATH}`;

function buildExporterUrlFromEnv(env: Env): string {
  const defaultUrlFromEnv = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (defaultUrlFromEnv && typeof defaultUrlFromEnv === "string") {
    return defaultUrlFromEnv;
  }

  const defaultUrlFromEnvAll = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (defaultUrlFromEnvAll && typeof defaultUrlFromEnvAll === "string") {
    return `${defaultUrlFromEnvAll}/${DEFAULT_COLLECTOR_RESOURCE_PATH}`;
  }

  return DEFAULT_COLLECTOR_URL;
}

function isNotNull<T>(x: T | null | undefined): x is T {
  return x !== null && x !== undefined;
}

function setupContextManager(
  contextManager: ContextManager | undefined,
): ContextManager {
  // undefined means 'register default'
  if (contextManager === undefined) {
    diag.debug("@vercel/otel: Configure context manager: default");
    const defaultContextManager = new AsyncLocalStorageContextManager();
    defaultContextManager.enable();
    context.setGlobalContextManager(defaultContextManager);
    return defaultContextManager;
  }

  diag.debug("@vercel/otel: Configure context manager: from configuration");
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  return contextManager;
}
