// Theme handoff, copy plumbing and motion for the Weave mode panel: the
// launcher's #weave-theme bootstrap fragment, the control page's parent theme
// messages, the magpie.copy / text.copy relay with its selection fallback,
// and the reduced-motion rules. Runs panel.js against the fake DOM.
//
// Run with: node --test test/*.test.mjs (from gateway/plugin).
import test from "node:test";
import assert from "node:assert/strict";

import {
  runPanel,
  settle,
  plainClone,
  click,
  CATALOG,
  LEAD,
  WORKER,
} from "./fake-dom.mjs";

const REV = "a".repeat(64);
const jsonResponse = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const controlState = (pairs, extra = {}) => ({ ok: true, mode: "hot", hot: true, revision: REV, pairs, ...extra });
const FUSION_PAIR = { id: "fusion", name: "手工名", lead: LEAD, worker: WORKER };

function decodeThemeFragment(href) {
  const match = /#weave-theme=([A-Za-z0-9-_]+)/.exec(href);
  if (!match) return null;
  const b64 = match[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
}

const controlRun = (rest = {}) =>
  runPanel({
    controlPage: true,
    models: CATALOG,
    fetchImpl: async (path) => {
      if (path === "./state") return jsonResponse(200, controlState([plainClone(FUSION_PAIR)]));
      throw new Error(`unexpected ${path}`);
    },
    ...rest,
  });

// ---- the launcher's theme fragment --------------------------------------------------

test("the bootstrap URL carries #weave-theme with dark, wall, copy and the host tokens", async () => {
  const { sandbox } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    control: { ready: true, hot: true, port: 39430, bootstrapPath: "/ui/bootstrap" },
    theme: {
      dark: true,
      lang: "zh-CN",
      wall: false,
      tokens: { accent: "#a5b4fc", bg: "#1a1a1e", card: "#232327", "fg-2": "#b9b9c1" },
    },
  });
  await settle(6);
  const payload = decodeThemeFragment(sandbox.location.href);
  assert.ok(payload, "the bootstrap URL carries a #weave-theme fragment");
  assert.equal(payload.v, 1);
  assert.equal(payload.dark, true);
  assert.equal(payload.wall, false);
  assert.equal(payload.copy, true, "magpie.copy exists on this bridge");
  assert.deepEqual(payload.tokens, { accent: "#a5b4fc", bg: "#1a1a1e", card: "#232327", "fg-2": "#b9b9c1" }, "known keys only, all strings");
});

test("the fragment reports copy:false when the bridge has no magpie.copy, and survives a sparse theme", async () => {
  const sparse = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    control: { ready: true, hot: true, port: 39430, bootstrapPath: "/ui/bootstrap" },
    theme: { dark: false },
    copy: false,
  });
  await settle(6);
  const payload = decodeThemeFragment(sparse.sandbox.location.href);
  assert.equal(payload.dark, false);
  assert.equal(payload.copy, false);
  assert.deepEqual(payload.tokens, {});

  const noTheme = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    control: { ready: true, hot: true, port: 39430, bootstrapPath: "/ui/bootstrap" },
  });
  await settle(6);
  assert.equal(decodeThemeFragment(noTheme.sandbox.location.href), null, "no magpie.theme, no fragment");
});

// ---- the control page's theme messages ------------------------------------------------

test("a parent theme message re-applies; other sources, unknown keys and non-strings are dropped", async () => {
  const { documentElement, postFromParent, windowHandlers } = controlRun();
  await settle();

  postFromParent({
    magpie: 1,
    event: "theme",
    data: {
      dark: true,
      lang: "en",
      wall: true,
      tokens: { accent: "#a5b4fc", "fg-2": "#b9b9c1", bogus: "#000000", red: 42 },
    },
  });
  assert.equal(documentElement.dataset.theme, "dark");
  assert.equal(documentElement.style.colorScheme, "dark");
  assert.equal(documentElement.getAttribute("data-magpie-wall"), "1");
  assert.equal(documentElement.lang, "en");
  assert.equal(documentElement.style["--magpie-accent"], "#a5b4fc");
  assert.equal(documentElement.style["--magpie-fg-2"], "#b9b9c1");
  assert.equal(documentElement.style["--magpie-bogus"], undefined, "unknown token keys are dropped");
  assert.equal(documentElement.style["--magpie-red"], undefined, "non-string values are dropped");

  // A message from anywhere but the parent is ignored.
  for (const fn of windowHandlers.message ?? []) {
    fn({ source: { not: "the-parent" }, data: { magpie: 1, event: "theme", data: { dark: false } } });
  }
  assert.equal(documentElement.dataset.theme, "dark", "other sources are ignored");

  // A non-magpie message from the parent is ignored too.
  postFromParent({ magpie: 2, event: "theme", data: { dark: false } });
  assert.equal(documentElement.dataset.theme, "dark");

  // Back to light: the wall attribute comes off and the scheme is light only.
  postFromParent({ magpie: 1, event: "theme", data: { dark: false, wall: null } });
  assert.equal(documentElement.dataset.theme, "light");
  assert.equal(documentElement.style.colorScheme, "light only");
  assert.equal(documentElement.getAttribute("data-magpie-wall"), null);
});

// ---- copy ------------------------------------------------------------------------------

test("launcher: magpie.copy runs synchronously in the click handler; 复制 -> 已复制 for 1.6s", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    options: { pairs: [plainClone(FUSION_PAIR)] },
  });
  await settle();
  click(nodes.get("copy-fusion"));
  // Synchronous: the host copy already ran, the label already flipped.
  assert.deepEqual(calls.copy, ["weave/fusion"], "magpie.copy was called synchronously inside the click handler");
  const copy = nodes.get("copy-fusion");
  const label = copy.children.find((child) => child.className === "copy-label");
  assert.equal(label.textContent, "已复制");
  assert.ok(copy.className.split(/\s+/).includes("done"), "the glyph pop is on (not reduced)");
  assert.equal(nodes.get("status").textContent, "已复制 weave/fusion");
  await settle();
  assert.equal(label.textContent, "复制", "the label flips back after the hold");
});

test("launcher: without magpie.copy the click selects the id and shows the fallback", async () => {
  const { nodes, selection } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    options: { pairs: [plainClone(FUSION_PAIR)] },
    copy: false,
  });
  await settle();
  click(nodes.get("copy-swarm"));
  await settle();
  assert.equal(selection.ranges.length, 1);
  assert.equal(selection.ranges[0].node, nodes.get("callid-swarm"), "the call id is selected");
  assert.equal(nodes.get("status").textContent, "已选中 weave/swarm，按 Ctrl+C（Mac 为 ⌘C）复制");
});

test("control page with weaveCopy: text.copy posts to the parent and resolves on the reply", async () => {
  const { nodes, messages, postFromParent } = controlRun({ weaveCopy: "1" });
  await settle();
  click(nodes.get("copy-swarm"));
  assert.equal(messages.length, 1, "one text.copy request was posted");
  const request = messages[0].message;
  assert.equal(request.magpie, 1);
  assert.equal(request.method, "text.copy");
  assert.deepEqual(plainClone(request.params), { text: "weave/swarm" });
  assert.equal(typeof request.id, "string");

  postFromParent({ magpie: 1, id: request.id, result: null });
  // The reply resolves synchronously: the label has already flipped.
  const label = nodes.get("copy-swarm").children.find((child) => child.className === "copy-label");
  assert.equal(label.textContent, "已复制");
  await settle();
  assert.equal(nodes.get("status").textContent, "已复制 weave/swarm");
});

test("control page without weaveCopy selects the id; an error reply and a timeout fall back too", async () => {
  // No weaveCopy flag: the pure fallback path.
  const plain = controlRun();
  await settle();
  click(plain.nodes.get("copy-fusion"));
  assert.equal(plain.messages.length, 0, "no text.copy request without the flag");
  assert.equal(plain.selection.ranges[0].node, plain.nodes.get("callid-fusion"));
  assert.equal(plain.nodes.get("status").textContent, "已选中 weave/fusion，按 Ctrl+C（Mac 为 ⌘C）复制");

  // An error reply: 无法写入剪贴板.
  const failing = controlRun({ weaveCopy: "1" });
  await settle();
  click(failing.nodes.get("copy-advisor"));
  const request = failing.messages[0].message;
  failing.postFromParent({ magpie: 1, id: request.id, error: { message: "denied" } });
  await settle();
  assert.equal(failing.nodes.get("status").textContent, "无法写入剪贴板，已选中 weave/advisor，请手动复制");
  assert.equal(failing.selection.ranges.at(-1).node, failing.nodes.get("callid-advisor"));

  // No reply within 3 s: the timeout fires the same fallback.
  const slow = controlRun({ weaveCopy: "1" });
  await settle();
  click(slow.nodes.get("copy-fusion"));
  await settle(); // the fake 3 s timer fires on settle
  assert.equal(slow.nodes.get("status").textContent, "无法写入剪贴板，已选中 weave/fusion，请手动复制");
});

// ---- motion --------------------------------------------------------------------------------

test("the launcher reveals once, the control page never does, and reduce skips the reveal", async () => {
  const launcher = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    options: { pairs: [plainClone(FUSION_PAIR)] },
  });
  await settle();
  const launcherClasses = launcher.root.className.split(/\s+/);
  assert.ok(launcherClasses.includes("reveal") && launcherClasses.includes("revealed"), "the launcher reveals once");

  const control = controlRun();
  await settle();
  const controlClasses = control.root.className.split(/\s+/);
  assert.ok(!controlClasses.includes("reveal") && !controlClasses.includes("revealed"), "the control page never animates (continuity)");

  const reduced = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    options: { pairs: [plainClone(FUSION_PAIR)] },
    reduced: true,
  });
  await settle();
  const reducedClasses = reduced.root.className.split(/\s+/);
  assert.ok(!reducedClasses.includes("reveal") && !reducedClasses.includes("revealed"), "under reduce there is no reveal");
});

test("under reduce the copy feedback is a text swap only (no glyph pop)", async () => {
  const { nodes, calls } = runPanel({
    provider: { id: "weave", name: "Weave" },
    models: CATALOG,
    options: { pairs: [plainClone(FUSION_PAIR)] },
    reduced: true,
  });
  await settle();
  click(nodes.get("copy-fusion"));
  assert.deepEqual(calls.copy, ["weave/fusion"]);
  const copy = nodes.get("copy-fusion");
  const label = copy.children.find((child) => child.className === "copy-label");
  assert.equal(label.textContent, "已复制", "the text still swaps");
  assert.ok(!copy.className.split(/\s+/).includes("done"), "but no pop class is added");
});

test("after the host rewrites <html lang>, the panel root still says zh-CN", async () => {
  const { root, documentElement } = controlRun();
  await settle();
  documentElement.lang = "en"; // what the bridge does on a language change
  assert.equal(root.getAttribute("lang"), "zh-CN");
});
