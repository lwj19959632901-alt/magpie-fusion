// Visual-harness stand-in for Magpie's `_magpie/bridge.js`, written from the
// documented bridge API (magpie.ready / context / theme / options.get/set /
// copy, the data-theme + color-scheme + data-magpie-wall + --magpie-* style
// application, theme re-posts and host-driven size). No Magpie code.
(() => {
  "use strict";
  const pending = new Map();
  let seq = 0;

  function applyTheme(data) {
    if (!data || typeof data !== "object") return;
    const root = document.documentElement;
    if (typeof data.dark === "boolean") {
      root.dataset.theme = data.dark ? "dark" : "light";
      root.style.colorScheme = data.dark ? "dark" : "light only";
    }
    if (typeof data.lang === "string" && data.lang) root.lang = data.lang;
    if (data.wall) root.setAttribute("data-magpie-wall", typeof data.wall === "string" ? data.wall : "1");
    else root.removeAttribute("data-magpie-wall");
    const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : {};
    for (const [key, value] of Object.entries(tokens)) {
      if (typeof value === "string") root.style.setProperty(`--magpie-${key}`, value);
    }
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = `bridge-${seq += 1}`;
      pending.set(id, { resolve, reject });
      parent.postMessage({ magpie: 1, id, method, params }, "*");
    });
  }

  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const magpie = {
    ready,
    context: { provider: null },
    theme: null,
    options: {
      get: () => request("options.get"),
      set: (next) => request("options.set", next),
    },
    // Synchronous on purpose: the host reads the user gesture off the click.
    copy: (text) => {
      parent.postMessage({ magpie: 1, method: "text.copy", params: { text } }, "*");
    },
  };
  window.magpie = magpie;

  window.addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const data = event.data;
    if (!data || data.magpie !== 1) return;
    if (data.event === "theme") {
      magpie.theme = { ...(magpie.theme || {}), ...data.data };
      applyTheme(data.data);
      return;
    }
    if (typeof data.id === "string" && pending.has(data.id)) {
      const entry = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error.message || "bridge error"));
      else entry.resolve(data.result);
    }
  });

  (async () => {
    const hello = await request("hello");
    magpie.context.provider = hello && hello.provider ? hello.provider : null;
    magpie.theme = hello && hello.theme ? hello.theme : null;
    if (magpie.theme) applyTheme(magpie.theme);
    resolveReady();
    // The real bridge watches the frame size for the host.
    if (typeof ResizeObserver === "function") {
      let last = 0;
      const observer = new ResizeObserver(() => {
        const measured = Math.ceil(document.documentElement.getBoundingClientRect().height);
        const height = Math.max(0, Math.min(2400, measured));
        if (height > 0 && height !== last) {
          last = height;
          parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*");
        }
      });
      observer.observe(document.documentElement);
    }
  })().catch(() => resolveReady());
})();
