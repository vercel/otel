import type { Context } from "@opentelemetry/api";
import type {
  Span,
  ReadableSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { diag } from "@opentelemetry/api";
import { isDraining } from "../vercel-request-context/is-draining";

let reported = false;

/** @internal */
export class FilterWhenDrainedSpanProcessor implements SpanProcessor {
  private pendingFlush: Promise<void> | undefined;

  constructor(
    private processor: SpanProcessor,
    private flushDelayMillis?: number,
  ) {}

  /**
   * With `flushDelayMillis`, a flush starts that long after the first call,
   * and every call made before it starts waits for that one. So requests that
   * end close together share one export, and each caller still waits for a
   * flush that started after its spans ended.
   */
  forceFlush(): Promise<void> {
    if (!this.flushDelayMillis) {
      return this.processor.forceFlush();
    }

    this.pendingFlush ??= new Promise<void>((resolve) => {
      setTimeout(resolve, this.flushDelayMillis);
    }).then(() => {
      this.pendingFlush = undefined;
      return this.processor.forceFlush();
    });
    return this.pendingFlush;
  }

  shutdown(): Promise<void> {
    return this.processor.shutdown();
  }

  onStart(span: Span, parentContext: Context): void {
    if (isDraining()) {
      if (!reported) {
        reported = true;
        diag.debug(
          "@vercel/otel: skipping automatic exporter due to configured trace drains",
        );
      }
      return;
    }
    this.processor.onStart(span, parentContext);
  }

  onEnding(span: Span): void {
    if (isDraining()) {
      return;
    }
    this.processor.onEnding?.(span);
  }

  onEnd(span: ReadableSpan): void {
    if (isDraining()) {
      return;
    }
    this.processor.onEnd(span);
  }
}
