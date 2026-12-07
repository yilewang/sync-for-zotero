import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const backgroundSource = fs.readFileSync(
  path.resolve(testDir, "../extension/background.js"),
  "utf8",
);
const injectedSource = fs.readFileSync(
  path.resolve(testDir, "../extension/injected.js"),
  "utf8",
);

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0, `start marker not found: ${startMarker}`);
  assert.ok(end > start, `end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

test("discoverZoteroPort probes last-known server first, scans remaining in parallel, and applies exponential backoff", async () => {
  const discoveryBlock = sliceBetween(
    backgroundSource,
    "function relayFetchWithTimeout(",
    "/** Reset stale extension state",
  );

  let clockNow = 1_000_000;
  const fetchCalls = [];
  let respondUrl = "http://127.0.0.1:23121/llm-for-zotero/webchat/debug";

  const context = vm.createContext({
    AbortController,
    Headers,
    Promise,
    Date: { now: () => clockNow },
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    RELAY_HOSTS: ["127.0.0.1", "localhost"],
    SERVER: "http://127.0.0.1:23119/llm-for-zotero/webchat",
    zoteroConnected: false,
    lastSuccessfulContact: 0,
    resetExtensionState() {},
    broadcastStatus() {},
    heartbeat: async () => {},
    relayFetch: async (url) => {
      fetchCalls.push(url);
      if (url === respondUrl) {
        return { ok: true, json: async () => ({ status: "idle" }) };
      }
      throw new Error("ECONNREFUSED");
    },
  });

  vm.runInContext(discoveryBlock, context);

  // 1. Initial discovery: tries last-known 23119 first, then finds 23121 in parallel.
  await context.discoverZoteroPort({ force: true });
  assert.equal(fetchCalls[0], "http://127.0.0.1:23119/llm-for-zotero/webchat/debug");
  assert.equal(context.SERVER, "http://127.0.0.1:23121/llm-for-zotero/webchat");
  assert.equal(context.zoteroConnected, true);

  // 2. Subsequent discovery when last-known is alive only sends 1 request.
  fetchCalls.length = 0;
  await context.discoverZoteroPort();
  assert.deepEqual(fetchCalls, ["http://127.0.0.1:23121/llm-for-zotero/webchat/debug"]);

  // 3. When Zotero goes offline, backoff prevents immediate re-probing until backoff elapses.
  respondUrl = null;
  fetchCalls.length = 0;
  await context.discoverZoteroPort();
  assert.equal(context.zoteroConnected, false);
  const firstFailCount = fetchCalls.length;
  assert.ok(firstFailCount > 1, "full parallel scan should run on miss");

  fetchCalls.length = 0;
  clockNow += 5_000; // inside 10s backoff window
  await context.discoverZoteroPort();
  assert.equal(fetchCalls.length, 0, "should skip discovery during backoff window");

  clockNow += 6_000; // past 10s backoff window
  await context.discoverZoteroPort();
  assert.ok(fetchCalls.length > 0, "should retry after backoff window elapses");
});

test("injected.js composer bridge rejects cross-frame events and posts with window.location.origin", async () => {
  const listeners = [];
  const posted = [];
  const windowStub = {
    __syncZoteroFetchPatched: 4,
    location: { origin: "https://chatgpt.com" },
    addEventListener(type, fn) {
      if (type === "message") listeners.push(fn);
    },
    getSelection() {
      return { removeAllRanges() {}, addRange() {} };
    },
    postMessage(payload, targetOrigin) {
      posted.push({ payload, targetOrigin });
    },
  };

  vm.runInNewContext(injectedSource, {
    window: windowStub,
    document: { querySelectorAll: () => [] },
    HTMLElement: class {},
    DataTransfer: class {},
    ClipboardEvent: class {},
    setTimeout,
    clearTimeout,
  });

  assert.equal(listeners.length, 1);

  // Cross-frame event must be ignored
  await listeners[0]({
    source: {},
    data: {
      source: "sync-zotero-content",
      type: "SYNC_ZOTERO_SET_COMPOSER_TEXT_V2",
      requestId: "req-cross",
      text: "hello",
    },
  });
  assert.equal(posted.length, 0, "cross-frame message should be ignored");

  // Same-window event responds with exact window.location.origin
  await listeners[0]({
    source: windowStub,
    data: {
      source: "sync-zotero-content",
      type: "SYNC_ZOTERO_SET_COMPOSER_TEXT_V2",
      requestId: "req-same",
      text: "hello",
    },
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].targetOrigin, "https://chatgpt.com");
  assert.equal(posted[0].payload.requestId, "req-same");
});
