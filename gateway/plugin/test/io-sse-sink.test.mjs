// createSseSink keepalive + memory behavior:
//   - no pings before activate();
//   - after activate(), a PING_FRAME every pingIntervalMs (default 15 s), unref'd;
//   - the timer is cleared on end / destroy / cancel / close;
//   - post-activation writes stream straight through without growing chunks[].
import test from "node:test";
import assert from "node:assert/strict";

import { SSE_PING_INTERVAL_MS, createSseSink } from "../engine.mjs";

const PING_FRAME = 'event: ping\ndata: {"type":"ping"}\n\n';
const decoder = new TextDecoder();

async function withTimerSpy(fn) {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const intervals = [];
  const cleared = [];
  globalThis.setInterval = (callback, ms, ...rest) => {
    const timer = realSetInterval(callback, ms, ...rest);
    intervals.push({ timer, ms });
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    cleared.push(timer);
    return realClearInterval(timer);
  };
  try {
    return await fn({ intervals, cleared });
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("createSseSink: default ping interval is 15 s, unref'd, and no timer exists before activate()", async () => {
  assert.equal(SSE_PING_INTERVAL_MS, 15_000);
  await withTimerSpy(async ({ intervals }) => {
    const sse = createSseSink();
    assert.equal(intervals.length, 0, "no keepalive timer before activate()");
    sse.activate();
    assert.equal(intervals.length, 1, "activate() starts the keepalive timer");
    assert.equal(intervals[0].ms, 15_000);
    assert.equal(intervals[0].timer.hasRef(), false, "keepalive timer is unref'd");
    const first = await sse.stream.getReader().read();
    assert.equal(decoder.decode(first.value), PING_FRAME, "activate() still sends ping first");
    sse.sink.destroy();
  });
});

test("createSseSink: periodic pings resume after activate(); buffered output keeps ping-before-buffer order", async () => {
  await withTimerSpy(async ({ intervals, cleared }) => {
    const sse = createSseSink({ pingIntervalMs: 20 });
    sse.sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    sse.sink.write("buffered-1\n");
    sse.sink.write("buffered-2\n");
    assert.equal(intervals.length, 0);
    sse.activate();
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].timer.hasRef(), false);

    const reader = sse.stream.getReader();
    assert.equal(decoder.decode((await reader.read()).value), PING_FRAME);
    assert.equal(decoder.decode((await reader.read()).value), "buffered-1\n");
    assert.equal(decoder.decode((await reader.read()).value), "buffered-2\n");

    // Wait for at least two periodic keepalive frames.
    const pings = [];
    const deadline = Date.now() + 1_000;
    while (pings.length < 2 && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        sleep(150).then(() => ({ done: false, value: new TextEncoder().encode("__timeout__") })),
      ]);
      const text = decoder.decode(chunk.value);
      if (text === "__timeout__") break;
      pings.push(text);
    }
    assert.ok(pings.length >= 2, `expected >=2 periodic pings, got ${pings.length}`);
    assert.ok(pings.every((text) => text === PING_FRAME), "every keepalive frame is the exact PING_FRAME");
    assert.equal(cleared.includes(intervals[0].timer), false, "timer still running before end()");

    sse.sink.end();
    assert.equal(cleared.includes(intervals[0].timer), true, "end() clears the keepalive timer");
    // Draining ends after queued frames.
    let done = false;
    for (let i = 0; i < 100 && !done; i += 1) done = (await reader.read()).done;
    assert.equal(done, true);
  });
});

test("createSseSink: no pings accumulate when never activated; end-before-activate never starts a timer", async () => {
  await withTimerSpy(async ({ intervals }) => {
    const sse = createSseSink({ pingIntervalMs: 15 });
    await sleep(60);
    assert.equal(intervals.length, 0, "without activate() no timer exists, so no ping accumulations");
    sse.sink.write("body");
    sse.sink.end();
    assert.equal(intervals.length, 0);
    sse.activate();
    assert.equal(intervals.length, 0, "activate after end flushes and closes without arming the timer");
    const reader = sse.stream.getReader();
    assert.equal(decoder.decode((await reader.read()).value), PING_FRAME);
    assert.equal(decoder.decode((await reader.read()).value), "body");
    assert.equal((await reader.read()).done, true);
  });
});

test("createSseSink: keepalive timer is cleared on end, destroy, cancel and close", async () => {
  for (const action of ["end", "destroy", "cancel", "stream-cancel"]) {
    await withTimerSpy(async ({ intervals, cleared }) => {
      const sse = createSseSink({ pingIntervalMs: 15 });
      sse.activate();
      assert.equal(intervals.length, 1, `${action}: timer armed`);
      const timer = intervals[0].timer;
      if (action === "end") {
        sse.sink.end();
      } else if (action === "destroy") {
        sse.sink.destroy();
      } else if (action === "cancel") {
        await sse.stream.getReader().cancel();
      } else {
        await sse.stream.cancel();
      }
      assert.equal(cleared.includes(timer), true, `${action}: timer cleared`);
      assert.equal(sse.closed(), true, `${action}: sink closed`);
      const before = cleared.length;
      await sleep(50);
      assert.equal(cleared.length, before, `${action}: no duplicate cleanup`);
    });
  }
});

test("createSseSink: post-activation writes are not retained in chunks[]", async () => {
  const sse = createSseSink({ pingIntervalMs: 0 });
  sse.sink.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  sse.sink.write("pre-1\n");
  sse.sink.write("pre-2\n");
  assert.deepEqual(sse.sink.chunks, ["pre-1\n", "pre-2\n"], "pre-activate writes are buffered in chunks");

  sse.activate();
  const reader = sse.stream.getReader();
  assert.equal(decoder.decode((await reader.read()).value), PING_FRAME);
  assert.equal(decoder.decode((await reader.read()).value), "pre-1\n");
  assert.equal(decoder.decode((await reader.read()).value), "pre-2\n");

  const retained = sse.sink.chunks.length;
  assert.equal(retained, 0, "activate() drops the pre-activate text copy for SSE streams");
  for (let i = 0; i < 200; i += 1) {
    assert.equal(sse.sink.write(`delta-${i}\n`), true);
    assert.equal(decoder.decode((await reader.read()).value), `delta-${i}\n`);
  }
  assert.equal(sse.sink.chunks.length, retained, "streaming writes never grow the retained chunk array");
  assert.ok(sse.sink.bytes > 0, "byte accounting is preserved");

  sse.sink.end();
  assert.equal((await reader.read()).done, true);
});

test("createSseSink: a JSON error body survives activate() in text() and streams as one error frame", async () => {
  const body = '{"type":"error","error":{"type":"api_error","message":"bad request"}}';
  const sse = createSseSink({ pingIntervalMs: 0 });
  sse.sink.writeHead(400, { "content-type": "application/json; charset=utf-8" });
  sse.sink.write(body);
  sse.sink.end();
  sse.activate();
  assert.equal(sse.text(), body, "the JSON error body stays available after activate()");
  assert.equal(sse.sink.bytes, Buffer.byteLength(body), "bytes count the encoded UTF-8 length once");
  const reader = sse.stream.getReader();
  assert.equal(decoder.decode((await reader.read()).value), PING_FRAME);
  const frame = decoder.decode((await reader.read()).value);
  assert.match(frame, /^event: error\ndata: /);
  assert.match(frame, /bad request/);
  assert.equal((await reader.read()).done, true);
});
