import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { SharedFlushSpanProcessor } from "./shared-flush-span-processor";

describe("SharedFlushSpanProcessor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function wrap(): {
    forceFlush: ReturnType<typeof vi.fn>;
    processor: SharedFlushSpanProcessor;
  } {
    const forceFlush = vi.fn((): Promise<void> => Promise.resolve());
    const inner: SpanProcessor = {
      onStart: vi.fn(),
      onEnd: vi.fn(),
      forceFlush,
      shutdown: () => Promise.resolve(),
    };
    return { forceFlush, processor: new SharedFlushSpanProcessor(inner, 100) };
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
