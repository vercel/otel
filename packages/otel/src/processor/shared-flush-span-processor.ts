import type { Context } from "@opentelemetry/api";
import type {
  Span,
  ReadableSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";

/**
 * @internal
 *
 * Lets requests that end close together share one flush. Each request asks
 * for a flush when it ends; without this, a busy instance sends one export
 * per request. A flush starts `delayMillis` after the first request asks for
 * it, and every request that asks before it starts waits for that one. So each
 * caller still waits for a flush that started after its spans ended.
 */
export class SharedFlushSpanProcessor implements SpanProcessor {
  private pendingFlush: Promise<void> | undefined;

  constructor(
    private processor: SpanProcessor,
    private delayMillis: number,
  ) {}

  forceFlush(): Promise<void> {
    if (!this.pendingFlush) {
      this.pendingFlush = new Promise<void>((resolve) => {
        setTimeout(resolve, this.delayMillis);
      }).then(() => {
        this.pendingFlush = undefined;
        return this.processor.forceFlush();
      });
    }
    return this.pendingFlush;
  }

  shutdown(): Promise<void> {
    return this.processor.shutdown();
  }

  onStart(span: Span, parentContext: Context): void {
    this.processor.onStart(span, parentContext);
  }

  onEnding(span: Span): void {
    this.processor.onEnding?.(span);
  }

  onEnd(span: ReadableSpan): void {
    this.processor.onEnd(span);
  }
}
