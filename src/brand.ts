import type { Env } from "./index";

const HEX = /^#[0-9a-f]{6}$/i;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Black or white text, whichever is easier to read on this color. */
function textOn(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "#000000" : "#ffffff";
}

/** Your name, logo and color, from "vars" in deploy.json. Without them, the pages say Arnold. */
export function brandOf(env: Env) {
  const own = env.BRAND_NAME?.trim();
  const ownLogo = env.BRAND_LOGO === "1"; // set by scripts/cloudflare.mjs when branding/logo.png exists
  const [light, dark = light] = (env.BRAND_ACCENT ?? "").split(",").map((s) => s.trim());
  let css = "";
  if (HEX.test(light) && HEX.test(dark)) {
    css += `:root{--accent:light-dark(${light},${dark});--on-accent:light-dark(${textOn(light)},${textOn(dark)})}`;
  }
  // The dark mode outline only suits Arnold's own lettering.
  if (own || ownLogo) css += ".logo{filter:none!important}";
  return { name: own || "Arnold", custom: Boolean(own), showLogo: !own || ownLogo, css };
}

/** Fills a page's __NONCE__, __BRAND__ and __HEADING__, and applies your logo and color. */
export function brandPage(page: string, env: Env, nonce: string) {
  const b = brandOf(env);
  const name = esc(b.name);
  let out = page
    .replaceAll("__NONCE__", nonce)
    .replaceAll("__BRAND__", () => name)
    .replaceAll("__HEADING__", () => (b.custom ? name : "License Portal"))
    .replace("</style>", () => `${b.css}</style>`);
  if (!b.showLogo) out = out.replace(/<img class="logo"[^>]*>/g, "");
  return out;
}
