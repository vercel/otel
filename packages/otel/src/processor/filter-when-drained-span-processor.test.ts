import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import type { VercelRequestContext } from "../vercel-request-context/api";
import { FilterWhenDrainedSpanProcessor } from "./filter-when-drained-span-processor";

const symbol = Symbol.for("@vercel/request-context");

function setRequestContext(context: VercelRequestContext): void {
  Object.defineProperty(globalThis, symbol, {
    configurable: true,
    value: { get: (): VercelRequestContext => context },
  });
}

describe("FilterWhenDrainedSpanProcessor", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, symbol);
  });

  function wrap(): {
    onEnding: ReturnType<typeof vi.fn>;
    processor: SpanProcessor;
  } {
    const onEnding = vi.fn();
    const inner: SpanProcessor = {
      onStart: vi.fn(),
      onEnding,
      onEnd: vi.fn(),
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };
    return { onEnding, processor: new FilterWhenDrainedSpanProcessor(inner) };
  }

  it("forwards onEnding when traces are not drained", () => {
    const { onEnding, processor } = wrap();
    const span = {} as Span;
    processor.onEnding?.(span);
    expect(onEnding).toHaveBeenCalledWith(span);
  });

  it("skips onEnding when traces are drained", () => {
    setRequestContext({
      waitUntil: vi.fn(),
      headers: {},
      url: "/",
      telemetry: { reportSpans: vi.fn(), traceDrains: ["drain"] },
    });
    const { onEnding, processor } = wrap();
    processor.onEnding?.({} as Span);
    expect(onEnding).not.toHaveBeenCalled();
  });
});

describe("FilterWhenDrainedSpanProcessor flushDelayMillis", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function wrap(): {
    forceFlush: ReturnType<typeof vi.fn>;
    processor: SpanProcessor;
  } {
    const forceFlush = vi.fn((): Promise<void> => Promise.resolve());
    const inner: SpanProcessor = {
      onStart: vi.fn(),
      onEnd: vi.fn(),
      forceFlush,
      shutdown: () => Promise.resolve(),
    };
    return {
      forceFlush,
      processor: new FilterWhenDrainedSpanProcessor(inner, 100),
    };
  }

  // Guards against one export per request on a busy instance.
  it("shares one flush between calls made before it starts", async () => {
    const { forceFlush, processor } = wrap();

    const first = processor.forceFlush();
    await vi.advanceTimersByTimeAsync(50);
    const second = processor.forceFlush();
    expect(forceFlush).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, second]);
    expect(forceFlush).toHaveBeenCalledTimes(1);
  });

  // Guards against a caller settling on a flush that started before its spans ended.
  it("starts a new flush for a call made after the previous one started", async () => {
    const { forceFlush, processor } = wrap();

    const first = processor.forceFlush();
    await vi.advanceTimersByTimeAsync(100);
    await first;
    const second = processor.forceFlush();
    expect(forceFlush).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);
    await second;
    expect(forceFlush).toHaveBeenCalledTimes(2);
  });
});
