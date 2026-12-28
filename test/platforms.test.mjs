// Files for each platform, team keys following their team, and the Turnstile check.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { verify } from "../clients/js/license.mjs";
import { ADMIN, ADMIN_PATH, start } from "./server.mjs";

let s;
before(async () => { s = await start({ r2: true }); });
after(() => s.stop());

const NOW = Math.floor(Date.now() / 1000);
const release = (body) => s.adminApi("releases", "", "POST", body);
const make = async (body) => (await s.admin("", "POST", body)).json;
const post = (path, body) => s.send("/v1/" + path, "POST", body);

test("a version can have a file for each platform, and each app gets its own", async () => {
  const url = (f) => "https://dl.example/" + f;
  const add = (version, platform, file, released_at) => release({ product: "app", version, platform, download_url: url(file), released_at });
  for (const r of [
    await add("1.0", null, "1.0-any", NOW - 900), await add("2.0", "darwin-aarch64", "2.0-arm", NOW - 500), await add("2.0", "darwin-x86_64", "2.0-intel", NOW - 490),
    await add("2.0", "windows-x86_64", "2.0-win", NOW - 480), await add("2.0", "universal", "2.0-uni", NOW - 470),
  ]) assert.equal(r.status, 201);
  assert.equal((await add("2.0", "windows-x86_64", "again")).status, 409);
  assert.equal((await add("1.0", null, "again")).status, 409);

  const { key } = await make({ product: "app" });
  const dl = async (platform) => (await post("releases/download", { key, product: "app", platform })).json;
  assert.equal((await dl("windows-x86_64")).download_url, url("2.0-win"));
  assert.equal((await dl("darwin-aarch64")).download_url, url("2.0-arm"));
  assert.equal((await dl("linux-x86_64")).download_url, url("2.0-uni"));
  assert.equal((await dl()).error, "platform_required", "never guess between a Mac and a Windows file");
  assert.equal((await post("releases/download", { key, product: "app", version: "1.0" })).json.download_url, url("1.0-any"));

  for (const [target, file] of [["darwin-aarch64", "2.0-arm"], ["windows-x86_64", "2.0-win"]]) {
    assert.equal((await s.send(`/v1/updates/tauri/app/${target}/1.0`)).json.platforms[target].url, url(file));
    assert.equal((await s.send("/v1/releases/app/latest?platform=" + target)).json.download_url, url(file));
    assert.equal((await post("releases/check", { key, product: "app", platform: target })).json.eligible_latest.download_url, url(file));
  }
  const feed = async (path) => (await s.send("/v1/updates/" + path)).text;
  assert.doesNotMatch(await feed("electron/app/latest.yml"), /arm|intel/);
  assert.match(await feed("electron/app/latest.yml?platform=windows-x86_64"), /2\.0-win/);
  assert.match(await feed("electron/app/latest-mac.yml?platform=darwin-x86_64"), /2\.0-intel/);
  assert.doesNotMatch(await feed("sparkle/app/appcast.xml"), /2\.0-win/);
  const arm = await feed("sparkle/app/appcast.xml?platform=darwin-aarch64");
  assert.ok(arm.includes("2.0-arm") && !arm.includes("2.0-intel"));
  assert.equal((await s.send("/v1/updates/electron/app/other.yml")).status, 404);
});

test("uploads with the same file name don't replace each other", async () => {
  const { key } = await make({ product: "up" });
  const ids = {};
  for (const platform of ["darwin-aarch64", "windows-x86_64"]) {
    ids[platform] = (await release({ product: "up", version: "1.0", platform })).json.id;
    const r = await fetch(`${s.url}/${ADMIN_PATH}/admin/api/releases/${ids[platform]}/artifact?filename=app.zip`, {
      method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: "file for " + platform,
    });
    assert.equal(r.status, 200);
  }
  const get = async (platform) => (await post("releases/download", { key, product: "up", platform })).text;
  assert.equal(await get("darwin-aarch64"), "file for darwin-aarch64");
  assert.equal(await get("windows-x86_64"), "file for windows-x86_64");
  await s.adminApi("releases", "/" + ids["darwin-aarch64"], "DELETE");
  assert.equal(await get("windows-x86_64"), "file for windows-x86_64");
});

test("updating keeps every release", () => {
  const db = new DatabaseSync(":memory:");
  const run = (f) => db.exec(readFileSync("migrations/" + f, "utf8"));
  for (const f of ["0001_init.sql", "0002_ai_access.sql", "0003_licensing_methods.sql", "0004_platform_features.sql", "0005_ecosystem_upgrades.sql"]) run(f);
  db.exec(`INSERT INTO releases (id, product, version, released_at, download_url, notes, required_plan, created_at, r2_key, platform, signature, sha256, file_size) VALUES
    (3, 'a', '1.0', 5, 'u', 'n', 'pro', 6, 'k', 'p', 's', 'h', 7), (9, 'a', '2.0', 8, NULL, '', NULL, 9, NULL, NULL, NULL, NULL, NULL)`);
  const all = () => db.prepare("SELECT id, product, version, released_at, download_url, notes, required_plan, created_at, r2_key, platform, signature, sha256, file_size FROM releases ORDER BY id").all();
  const before = all();
  run("0008_release_platforms.sql");
  assert.deepEqual(all(), before);
  db.exec("INSERT INTO releases (product, version, released_at, platform) VALUES ('a', '1.0', 1, 'other')");
  assert.throws(() => db.exec("INSERT INTO releases (product, version, released_at) VALUES ('a', '2.0', 1)"), /UNIQUE/);
});

test("a team key follows its team's domains, products, grace period, swap limit and suspension", async () => {
  const team = await make({ product: "core", extra_products: ["cli"], allowed_domains: ["acme.com"], grace_days: 5, max_swaps_per_month: 1, max_machines: 3 });
  const sub = (await post("portal/subkeys", { key: team.key })).json;
  const activate = (domain, product = "core", machine_id = "m") => post("activate", { key: sub.key, product, machine_id, domain });
  assert.equal((await activate("evil.com")).json.error, "domain_not_allowed");
  assert.equal((await activate()).json.error, "domain_not_allowed");
  const ok = await activate("acme.com", "cli");
  assert.equal(ok.status, 200);
  const read = (domain) => verify(ok.json.token, { publicKey: s.publicKey, product: "cli", machineId: "m", domain });
  assert.ok(await read("acme.com"));
  assert.equal(await read("evil.com"), null, "the signed license carries the domains too");

  await post("deactivate", { key: sub.key, product: "core", machine_id: "m", domain: "acme.com" });
  assert.equal((await activate("acme.com", "core", "m2")).json.error, "swap_limit_reached");

  await s.admin(`/${team.id}`, "PATCH", { expires_at: NOW - 60, max_swaps_per_month: null });
  assert.equal((await activate("acme.com")).json.in_grace, true);

  await release({ product: "core", version: "1.0", download_url: "https://dl.example/core" });
  await s.admin(`/${team.id}`, "PATCH", { suspended: true });
  assert.equal((await post("releases/check", { key: sub.key, product: "core" })).json.error, "suspended");
  assert.equal((await post("usage", { key: sub.key, product: "core", metric: "calls" })).json.error, "suspended");
});

test("Turnstile shows on both pages, and each request needs a fresh token from that page", async () => {
  const t = await start({ bindings: { TURNSTILE_SECRET_KEY: "x", TURNSTILE_SITE_KEY: "1x00000000000000000000AA" } });
  try {
    for (const page of ["/portal", "/redeem"]) {
      const r = await t.send(page);
      assert.match(r.text, /api\.js\?render=explicit/);
      assert.match(r.headers.get("content-security-policy"), /script-src 'nonce-[^']+' https:\/\/challenges\.cloudflare\.com; frame-src https:\/\/challenges\.cloudflare\.com;/);
    }
    const { key } = (await t.admin("", "POST", { product: "app" })).json;
    const look = (turnstile_token) => t.send("/v1/portal/license", "POST", { key, turnstile_token });
    assert.equal((await look()).json.error, "turnstile_failed");
    assert.equal((await look("good-portal-1")).status, 200);
    assert.equal((await look("good-portal-1")).status, 403, "used already");
    assert.equal((await look("good-redeem-2")).status, 403, "from another page");
    assert.equal((await look("good-portal-" + "a".repeat(2036))).status, 200, "tokens can be 2048 characters long");
    await t.adminApi("vouchers", "", "POST", { product: "app", code: "HELLO1" });
    const redeem = (turnstile_token) => t.send("/v1/redeem", "POST", { code: "HELLO1", email: "a@b.co", turnstile_token });
    assert.equal((await redeem("good-portal-3")).status, 403);
    assert.equal((await redeem("good-redeem-3")).status, 201);
  } finally { await t.stop(); }
  // Off by default, and a half-finished setup says what's missing.
  assert.doesNotMatch((await s.send("/portal")).text, /challenges\.cloudflare/);
  const half = await start({ bindings: { TURNSTILE_SECRET_KEY: "x" } });
  try { assert.match((await half.send("/v1/portal/license", "POST", { key: "k" })).json.message, /TURNSTILE_SITE_KEY is missing/); } finally { await half.stop(); }
});
