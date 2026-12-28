// Shows Cloudflare Turnstile on a page when it is set up. Without it, the page asks for nothing.
import type { Env } from "./index";

const HOST = "https://challenges.cloudflare.com";

export function turnstileSiteKey(env: Env) {
  const key = env.TURNSTILE_SITE_KEY?.trim() ?? "";
  return env.TURNSTILE_SECRET_KEY?.trim() && /^[\w-]+$/.test(key) ? key : null;
}

/** Extra Content-Security-Policy sources the widget needs. */
export const turnstileCsp = (env: Env) =>
  turnstileSiteKey(env) ? { script: ` ${HOST}`, frame: ` frame-src ${HOST};` } : { script: "", frame: "" };

/**
 * Gives the page a humanToken() function. A token works only once, so the page calls it before every
 * protected request. The widget stays hidden in #human-check unless the visitor has to do something.
 */
export function withTurnstile(page: string, env: Env, nonce: string, action: string) {
  const key = turnstileSiteKey(env);
  const script = !key ? `<script nonce="${nonce}">window.humanToken = async () => undefined;</script>` : `<script nonce="${nonce}">
{
  let id, done;
  const ready = new Promise((resolve) => { window.turnstileReady = resolve; });
  const late = () => new Promise((_, reject) => setTimeout(() =>
    reject(new Error("The human check didn't load. Turn off any content blocker and try again.")), 15000));
  window.humanToken = async () => {
    await Promise.race([ready, late()]);
    return new Promise((resolve, reject) => {
      done = { resolve, reject };
      const failed = () => { done.reject(new Error("The human check failed. Please try again.")); return true; };
      if (id === undefined) {
        id = turnstile.render("#human-check", {
          sitekey: "${key}", action: "${action}", execution: "execute", appearance: "interaction-only", "refresh-expired": "never",
          callback: (token) => done.resolve(token), "error-callback": failed, "timeout-callback": failed,
        });
      } else turnstile.reset(id);
      turnstile.execute(id);
    });
  };
}
</script>
<script nonce="${nonce}" src="${HOST}/turnstile/v0/api.js?render=explicit&onload=turnstileReady" async defer></script>`;
  return page.replace("<!-- human check -->", () => `<div id="human-check"></div>\n${script}`);
}
