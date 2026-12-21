// Load the APIs that the legacy PDF.js build assumes exist on both sides of its worker.
import "core-js/actual/array-buffer/transfer-to-fixed-length.js";
import "core-js/actual/array/at.js";
import "core-js/actual/object/has-own.js";
import "core-js/actual/promise/with-resolvers.js";
import "core-js/actual/string/at.js";
import "core-js/actual/structured-clone.js";
import "core-js/actual/typed-array/at.js";

if (!(Symbol.asyncIterator in ReadableStream.prototype)) {
  Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    async *value(this: ReadableStream<unknown>) {
      const reader = this.getReader();
      let finished = false;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) { finished = true; return; }
          yield chunk.value;
        }
      } catch (error) {
        finished = true;
        throw error;
      } finally {
        try {
          if (!finished) await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      }
    },
  });
}
