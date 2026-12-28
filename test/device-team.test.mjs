import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { start } from "./server.mjs";

let s;
before(async () => { s = await start(); });
after(() => s.stop());

test("a team member's key used for device sign-in follows the team's rules", async () => {
  const team = await s.admin("", "POST", { product: "team-app", max_machines: 3, allowed_domains: ["example.com"], extra_products: ["side-app"] });
  const member = await s.send("/v1/portal/subkeys", "POST", { key: team.json.key, email: "member@example.com" });
  assert.ok(member.json.key, member.text);
  const begin = await s.send("/v1/device/start", "POST", { product: "side-app", machine_id: "laptop" });
  const ok = await s.send("/v1/device/approve", "POST", { user_code: begin.json.user_code, key: member.json.key });
  assert.equal(ok.status, 200, ok.text);
  const { token } = (await s.send("/v1/device/poll", "POST", { device_code: begin.json.device_code })).json;
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
  assert.match(JSON.stringify(claims), /example\.com/);
});
