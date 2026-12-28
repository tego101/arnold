import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN_PATH, start } from "./server.mjs";

const get = async (s, path) => {
  const r = await fetch(s.url + path, { redirect: "manual" });
  return { status: r.status, to: r.headers.get("location"), text: await r.text() };
};
const using = async (bindings, run) => {
  const s = await start({ bindings });
  try { await run(s); } finally { await s.stop(); }
};

test("a new install opens on the customer portal, not Arnold's landing page", () => using({}, async (s) => {
  const home = await get(s, "/");
  assert.deepEqual([home.status, home.to], [302, "/portal"]);
  assert.match((await get(s, "/portal")).text, /<title>License Portal - Arnold<\/title>/);
}));

test("HOME_PAGE can show the landing page, redirect, or turn / off", async () => {
  await using({ HOME_PAGE: "landing" }, async (s) => assert.match((await get(s, "/")).text, /Open-source software licensing/));
  await using({ HOME_PAGE: "https://acme.example/pricing" }, async (s) => assert.equal((await get(s, "/")).to, "https://acme.example/pricing"));
  await using({ HOME_PAGE: "off" }, async (s) => {
    assert.equal((await get(s, "/")).status, 404);
    assert.equal((await get(s, "/portal")).status, 200);
  });
});

test("PORTAL=off leaves only the API and the admin page", () => using({ PORTAL: "off" }, async (s) => {
  for (const path of ["/", "/portal", "/redeem"]) assert.equal((await get(s, path)).status, 404);
  await s.adminApi("vouchers", "", "POST", { product: "app", code: "HELLO1" });
  assert.equal((await s.send("/v1/redeem", "POST", { code: "HELLO1", email: "a@b.co" })).status, 201, "your own page can still redeem codes");
  const { key } = (await s.admin("", "POST", { product: "app" })).json;
  assert.equal((await s.send("/v1/portal/license", "POST", { key })).status, 404);
  assert.equal((await s.send("/v1/activate", "POST", { key, product: "app", machine_id: "m" })).status, 200);
  assert.equal((await get(s, `/${ADMIN_PATH}/admin`)).status, 200);
  s.purchase("cs_api");
  assert.doesNotMatch((await get(s, "/success?session_id=cs_api")).text, /\/portal/);
}));

test("a white-labeled server never says Arnold to customers", () => using(
  { BRAND_NAME: "Acme & <Co> $&", BRAND_ACCENT: "#112233,#ffee00" }, async (s) => {
    s.purchase("cs_brand");
    for (const path of ["/portal", "/redeem", "/success?session_id=cs_brand", `/${ADMIN_PATH}/admin`]) {
      const { status, text } = await get(s, path);
      assert.equal(status, 200, path);
      assert.ok(text.includes("Acme &amp; &lt;Co&gt; $&amp;"), path);
      assert.ok(text.includes("--accent:light-dark(#112233,#ffee00);--on-accent:light-dark(#ffffff,#000000)"), path);
      assert.doesNotMatch(text, /src="\/logo\.png"|__[A-Z]+__/, path);
      if (!path.includes("admin")) assert.doesNotMatch(text, /arnold/i, path);
    }
    assert.doesNotMatch((await get(s, "/v1/openapi.json")).text, /arnold/i);
  }));

test("your own logo is shown when there is one, and a bad color is ignored", () => using(
  { BRAND_NAME: "Acme", BRAND_LOGO: "1", BRAND_ACCENT: "red}body{display:none" }, async (s) => {
    const { text } = await get(s, "/portal");
    assert.match(text, /src="\/logo\.png"/);
    assert.ok(text.includes(".logo{filter:none!important}") && !text.includes("display:none}"));
  }));

test("the admin page is only at its secret prefix", async () => {
  await using({}, async (s) => {
    const missing = await get(s, "/nothing-here");
    for (const path of ["/admin", "/wrong1/admin", "/wrong1/admin/api/licenses"]) assert.deepEqual(await get(s, path), missing);
    assert.equal((await get(s, `/${ADMIN_PATH}/admin`)).status, 200);
  });
  await using({ ADMIN_PATH: "" }, async (s) => assert.equal((await get(s, "/admin")).status, 404));
});
