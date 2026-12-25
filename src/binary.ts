import { Buffer } from 'buffer';

let cachedEncoderCtor: typeof TextEncoder | undefined;
let cachedEncoder: TextEncoder | undefined;
let cachedDecoderCtor: typeof TextDecoder | undefined;
let cachedDecoder: TextDecoder | undefined;

function getUtf8Encoder(): TextEncoder | undefined {
  if (typeof TextEncoder !== 'function') {
    return undefined;
  }
  if (cachedEncoderCtor !== TextEncoder || !cachedEncoder) {
    cachedEncoderCtor = TextEncoder;
    cachedEncoder = new TextEncoder();
  }
  return cachedEncoder;
}

function getUtf8Decoder(): TextDecoder | undefined {
  if (typeof TextDecoder !== 'function') {
    return undefined;
  }
  if (cachedDecoderCtor !== TextDecoder || !cachedDecoder) {
    cachedDecoderCtor = TextDecoder;
    // Preserve leading U+FEFF so packet fields and msgKey inputs stay byte-exact.
    cachedDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
  }
  return cachedDecoder;
}

/** Normalize an array-like byte sequence or shared view into a non-shared Uint8Array. */
export function toUint8ArrayView(input: Uint8Array | ArrayLike<number>): Uint8Array {
  if (!input || input.length === 0) {
    return new Uint8Array(0);
  }
  if (input instanceof Uint8Array) {
    if (typeof SharedArrayBuffer !== 'undefined' && input.buffer instanceof SharedArrayBuffer) {
      return input.slice();
    }
    return input;
  }
  const out = new Uint8Array(input.length);
  // tslint:disable-next-line:prefer-for-of
  for (let i = 0; i < input.length; i++) {
    out[i] = input[i];
  }
  return out;
}

/** Encode a JavaScript string into UTF-8 bytes without call-stack expansion or URIError on lone surrogates. */
export function stringToUtf8Bytes(str: string): Uint8Array {
  if (!str || str.length === 0) {
    return new Uint8Array(0);
  }
  const encoder = getUtf8Encoder();
  if (encoder) {
    return encoder.encode(str);
  }
  const buf = Buffer.from(str, 'utf8');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Encode a JavaScript string into a UTF-8 byte number[] for legacy public APIs. */
export function stringToUtf8Array(str: string): number[] {
  const bytes = stringToUtf8Bytes(str);
  const out = new Array<number>(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[i];
  }
  return out;
}

/** Decode UTF-8 bytes into a JavaScript string without call-stack argument expansion. */
export function utf8BytesToString(input: Uint8Array | ArrayLike<number>): string {
  if (!input || input.length === 0) {
    return '';
  }
  const bytes = toUint8ArrayView(input);
  const decoder = getUtf8Decoder();
  if (decoder) {
    return decoder.decode(bytes);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

/** Convert raw single-byte values (0..255) to a Latin-1 string without call-stack argument expansion. */
export function latin1BytesToString(input: Uint8Array | ArrayLike<number>): string {
  if (!input || input.length === 0) {
    return '';
  }
  const chunkSize = 4096;
  const len = input.length;
  if (len <= chunkSize) {
    let out = '';
    // tslint:disable-next-line:prefer-for-of
    for (let i = 0; i < len; i++) {
      // tslint:disable-next-line:no-bitwise
      out += String.fromCharCode(input[i] & 0xff);
    }
    return out;
  }
  const parts: string[] = [];
  for (let offset = 0; offset < len; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, len);
    let chunk = '';
    for (let i = offset; i < end; i++) {
      // tslint:disable-next-line:no-bitwise
      chunk += String.fromCharCode(input[i] & 0xff);
    }
    parts.push(chunk);
  }
  return parts.join('');
}

/** Append bytes into a number[] buffer in O(N) without call-stack argument expansion. */
export function appendBytes(target: number[], source: ArrayLike<number>): void {
  if (!source || source.length === 0) {
    return;
  }
  const start = target.length;
  const len = source.length;
  target.length = start + len;
  for (let i = 0; i < len; i++) {
    target[start + i] = source[i];
  }
}

/** Concatenate multiple Uint8Array frames into one contiguous Uint8Array without intermediate number[]. */
export function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.byteLength;
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
