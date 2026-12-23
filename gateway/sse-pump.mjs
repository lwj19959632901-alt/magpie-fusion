// gateway/sse-pump.mjs — incremental SSE body pump shared by the three stream
// readers (llm.mjs, responses-codec.mjs, client-codec.mjs).
//
// Pure functions only: no engine/store imports, no I/O, no third-party
// dependencies. One implementation so the incremental-scan and CRLF fixes
// cannot drift between the gateway's upstream reader and the two client
// dialect codecs.

/**
 * Pump one response body through the SSE parser.
 *
 * `body` may be a node:http IncomingMessage (async iterable of Buffers — the
 * httpJsonFetch stream extension) or a web ReadableStream (global fetch); both
 * are read incrementally, so a frame is dispatched the moment its terminating
 * blank line arrives instead of after the whole answer. A throw from onFrame
 * tears the transport down through the iterator's return()/cancel().
 *
 * The pending text is scanned incrementally instead of rebuilding the whole
 * buffer per chunk: the old `(buffer + text).replace(/\r\n/g, "\n")` re-copied
 * and re-scanned every unframed byte on every chunk (O(n²) on fragmented
 * streams, e.g. byte-per-chunk transports). The cursor rules, byte-identical
 * to that whole-buffer pass:
 *   - each chunk is CRLF-normalized and scanned on its own (a flat string, so
 *     String#indexOf never re-walks the accumulated buffer);
 *   - a frame boundary can straddle a chunk seam only as the pending buffer's
 *     last byte ("\n", tracked in `tail`) plus the chunk's leading "\n";
 *   - a CR at a chunk tail is held in `pendingCr` until the next chunk decides
 *     whether it pairs with a leading LF into CRLF or stays a literal CR; a
 *     lone CR anywhere else is literal content, exactly as before;
 *   - the buffer is only appended to, and sliced once per dispatched frame.
 * Frame semantics (strict blank-line boundaries, message_stop early exit, EOF
 * residual frame, buffered-JSON fallback) are unchanged.
 *
 * `options.onReader(reader)` is called synchronously with the ReadableStream
 * reader before the first read, so a caller (responses-codec) can keep the
 * reader for a downstream cancel() while still letting this pump own the
 * read loop and its reader.cancel() cleanup. `options.preferReader` forces the
 * ReadableStream reader branch over the async-iterable branch (web streams
 * expose both; the codecs historically read through getReader()).
 * `options.decoder` overrides the default TextDecoder.
 */
export async function pumpSseBody(body, onFrame, isDone, onRaw, options = {}) {
  const decoder = options.decoder ?? new TextDecoder();
  let buffer = ""; // normalized text of the unframed tail; appended to, sliced per frame
  let tail = ""; // last character of buffer ("" when empty), so the rope is never re-read
  let pendingCr = false; // the previous chunk ended on CR: CRLF half or literal, next chunk decides
  const emit = (frame) => {
    if (!isDone()) onFrame(frame); // frames after message_stop are not ours
  };
  const feed = (text) => {
    if (!text) return;
    onRaw?.(text);
    let piece = text;
    if (pendingCr) {
      // The held-back CR is half a CRLF when this chunk starts with its LF;
      // with anything else it was a literal CR.
      piece = text.charCodeAt(0) === 10 ? "\n" + text.slice(1) : "\r" + text;
      pendingCr = false;
    }
    let rest = piece.replace(/\r\n/g, "\n");
    if (rest.charCodeAt(rest.length - 1) === 13) {
      // A CR at the chunk tail: hold it until the next chunk tells whether an
      // LF follows, so a CRLF split across chunks collapses like an in-chunk
      // pair (the old accumulated-buffer replace did the same).
      pendingCr = true;
      rest = rest.slice(0, -1);
    }
    if (tail === "\n" && rest.charCodeAt(0) === 10) {
      // Blank line across the chunk seam: the pending buffer's last "\n" plus
      // this chunk's leading "\n" terminate a frame.
      emit(buffer.slice(0, -1));
      buffer = "";
      rest = rest.slice(1);
    }
    for (;;) {
      const cut = rest.indexOf("\n\n");
      if (cut < 0) break;
      emit(buffer + rest.slice(0, cut));
      buffer = "";
      rest = rest.slice(cut + 2);
    }
    if (rest) {
      buffer += rest;
      tail = rest[rest.length - 1];
    }
    if (!buffer) tail = "";
  };
  const decode = (chunk) =>
    typeof chunk === "string" ? chunk : decoder.decode(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), { stream: true });

  if (typeof body[Symbol.asyncIterator] === "function" && !(options.preferReader === true && typeof body.getReader === "function")) {
    // A generator/stream that is abandoned mid-iteration must be closed, or a
    // node:http socket stays open; for-await does that through return(), this
    // wrapper only makes it explicit and immune to a transport that ignores it.
    const iterator = body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const { done, value } = await iterator.next();
        if (done) break;
        feed(decode(value));
        // message_stop is the end of the message: do not wait for the server
        // to close the connection.
        if (isDone()) break;
      }
    } finally {
      try {
        await iterator.return?.();
      } catch {
        // Already closed.
      }
    }
  } else if (typeof body.getReader === "function") {
    const reader = body.getReader();
    options.onReader?.(reader);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        feed(decode(value));
        if (isDone()) break;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed or errored.
      }
    }
  } else {
    throw new Error("response body is neither async iterable nor a readable stream");
  }
  feed(decoder.decode());
  if (pendingCr) {
    // EOF is not an LF: the held-back CR was a literal character, exactly as
    // the old accumulated-buffer replace left it for the residual frame.
    buffer += "\r";
  }
  if (buffer.trim() && !isDone()) onFrame(buffer);
}
