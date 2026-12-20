// Theme sets for the Weave panel visual harness, mirroring Magpie's host
// tokens (yetone/magpie@5674a65). Zero dependencies; used by run.mjs only.
//
// Over a wallpaper Magpie paints a veil of color-mix(bg 84%, transparent)
// over the picture, and --card inside a view is a 40% mix over that veil;
// tokens.pane equals that 40% card. The harness precomputes the solids the
// same way so contrast math stays exact.

const LIGHT = {
  bg: "#f4f4f6", card: "#ffffff", fg: "#1c1c21", "fg-2": "#4b4b53",
  muted: "#68686f", faint: "#6e6e76", line: "#e3e3e8",
  accent: "#4f46e5", "accent-soft": "#eeedfd", "accent-fg": "#ffffff",
  green: "#189a58", red: "#d64545", amber: "#b45309",
};
const DARK = {
  bg: "#1a1a1e", card: "#232327", fg: "#ededf1", "fg-2": "#b9b9c1",
  muted: "#9c9ca6", faint: "#90909a", line: "#333339",
  accent: "#a5b4fc", "accent-soft": "#2b2c47", "accent-fg": "#14142a",
  green: "#6fd99b", red: "#f28b82", amber: "#f2b544",
};
const FONT = '"Inter","Segoe UI",system-ui,sans-serif';
const CODE = '"Cascadia Code",ui-monospace,monospace';

function hexToRgb(hex) {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
}
function rgbToHex(rgb) {
  return `#${rgb.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0")).join("")}`;
}
/** srgb lerp: top at topWeight over bottom. */
function mixHex(top, topWeight, bottom) {
  const t = hexToRgb(top);
  const b = hexToRgb(bottom);
  return rgbToHex(t.map((channel, index) => channel * topWeight + b[index] * (1 - topWeight)));
}

function wallTheme(base, picture) {
  const veil = mixHex(base.bg, 0.84, picture);
  const card = mixHex(base.card, 0.4, veil);
  return {
    dark: base === DARK,
    wall: `flat:${picture}`,
    picture,
    veil,
    tokens: { ...base, card, pane: card, font: FONT, code: CODE },
  };
}

export const THEMES = {
  light: { dark: false, wall: null, picture: null, veil: null, tokens: { ...LIGHT, pane: LIGHT.card, font: FONT, code: CODE } },
  dark: { dark: true, wall: null, picture: null, veil: null, tokens: { ...DARK, pane: DARK.card, font: FONT, code: CODE } },
  "wall-light": wallTheme(LIGHT, "#000000"),
  "wall-dark": wallTheme(DARK, "#ffffff"),
};

export const THEME_NAMES = ["light", "dark", "wall-light", "wall-dark"];

/** The panel ground backdrop for contrast math: the solid box background. */
export function backdropOf(theme) {
  return theme.tokens.card;
}

/** The same pure-JS base64url panel.js uses (kept dependency-free on purpose). */
export function base64UrlEncode(text) {
  const binary = unescape(encodeURIComponent(text));
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < binary.length; i += 3) {
    const a = binary.charCodeAt(i);
    const b = binary.charCodeAt(i + 1);
    const c = binary.charCodeAt(i + 2);
    out += alphabet[a >> 2];
    out += alphabet[((a & 3) << 4) | (Number.isNaN(b) ? 0 : b >> 4)];
    if (!Number.isNaN(b)) out += alphabet[((b & 15) << 2) | (Number.isNaN(c) ? 0 : c >> 6)];
    if (!Number.isNaN(c)) out += alphabet[c & 63];
  }
  return out;
}

/** #weave-theme fragment builder, mirroring panel.js themeFragment(). */
export function themeFragment(theme, { copy = true } = {}) {
  return `#weave-theme=${base64UrlEncode(JSON.stringify({
    v: 1,
    dark: theme.dark === true,
    wall: typeof theme.wall === "string" && theme.wall ? theme.wall : Boolean(theme.wall),
    copy,
    tokens: theme.tokens,
  }))}`;
}
