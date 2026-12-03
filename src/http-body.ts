/**
 * Request bodies for the hosted HTTP server.
 *
 * Chunks are kept as Buffers and decoded once at the end. Decoding each chunk
 * on its own (the old `data += chunk`) turns any multi-byte UTF-8 character
 * that straddles two network chunks into U+FFFD, which quietly corrupted
 * accented letters and emoji in large emails.
 *
 * Past `maxBytes` we stop buffering (the heap stays flat) but keep draining,
 * so the client gets a clean 413 at the end of the body instead of a
 * connection reset mid-upload. Only past `hardCeiling` is the socket cut.
 */
import type { EventEmitter } from "node:events";

export const BODY_TOO_LARGE = Symbol("body-too-large");

export interface BodySource extends EventEmitter {
  destroy(): void;
}

export function readJsonBody(
  req: BodySource,
  opts: { maxBytes: number; hardCeiling: number },
): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    let done = false;
    const finish = (value: unknown) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (c: Buffer | string) => {
      const buf = typeof c === "string" ? Buffer.from(c, "utf8") : c;
      bytes += buf.length;
      if (bytes > opts.hardCeiling) {
        req.destroy();
        finish(BODY_TOO_LARGE);
        return;
      }
      if (bytes > opts.maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (tooLarge) {
        finish(BODY_TOO_LARGE);
        return;
      }
      if (!chunks.length) {
        finish(undefined);
        return;
      }
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        finish(undefined);
      }
    });
    req.on("error", () => finish(undefined));
  });
}

/** The 413 text. A model reads it, so it says what to do next. */
export function bodyTooLargeMessage(maxBytes: number): string {
  const mb = Math.round(maxBytes / (1024 * 1024));
  return (
    `Request body exceeds the ${mb}MB limit, so nothing was done. ` +
    "Inline images (base64 or data: URIs) are the usual cause. " +
    "Upload images one or two at a time with upload_images, " +
    "use create_upload_link for big files (the client drops them on a page and you get hosted URLs), " +
    "or pass https image URLs instead of inline data. Then put the hosted URLs in the HTML and save again."
  );
}
