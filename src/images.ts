/**
 * Image helpers for the upload_images tool (PRJ-936): accept what design
 * tools and agents hand over (raw base64 or a data: URI), sniff the real
 * type from the bytes, and read the pixel size so the tool can suggest the
 * display width for a 2x export. Dependency-free on purpose: the npm package
 * ships with only the MCP SDK and zod.
 */

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const EXT: Record<ImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Detect the image type from magic bytes. */
export function sniffImage(buf: Uint8Array): ImageMime | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  return null;
}

/** Pixel size of a PNG, JPEG, GIF or WebP (VP8X/VP8/VP8L), or null. */
export function imageSize(buf: Uint8Array): { width: number; height: number } | null {
  const type = sniffImage(buf);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  try {
    if (type === "image/png" && buf.length >= 24) return { width: view.getUint32(16), height: view.getUint32(20) };
    if (type === "image/gif" && buf.length >= 10) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (type === "image/jpeg") {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        // SOF0-SOF15 except DHT (C4), JPG (C8), DAC (CC)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: view.getUint16(i + 5), width: view.getUint16(i + 7) };
        }
        i += 2 + view.getUint16(i + 2);
      }
      return null;
    }
    if (type === "image/webp" && buf.length >= 30) {
      const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
      if (chunk === "VP8X") return { width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)) };
      if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      if (chunk === "VP8L") {
        const b = view.getUint32(21, true);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Raw base64 or a data: URI -> bytes, sniffed type, clean base64. */
export function normaliseImageInput(input: string): { buf: Buffer; base64: string; mime: ImageMime; ext: string } | null {
  let b64 = input.trim();
  const comma = b64.startsWith("data:") ? b64.indexOf(",") : -1;
  if (comma !== -1) b64 = b64.slice(comma + 1);
  b64 = b64.replace(/\s+/g, "");
  if (!b64) return null;
  const buf = Buffer.from(b64, "base64");
  const mime = sniffImage(buf);
  if (!mime) return null;
  return { buf, base64: buf.toString("base64"), mime, ext: EXT[mime] };
}

export function mimeForPath(path: string): ImageMime | null {
  const ext = path.toLowerCase().split(".").pop() ?? "";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return null;
}
