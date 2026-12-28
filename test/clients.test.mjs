import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verify } from "../clients/js/license.mjs";

const data = JSON.parse(readFileSync("clients/test-tokens.json", "utf8"));
test("JS client agrees with the shared tokens", async () => {
  for (const c of data.cases) {
    const claims = await verify(c.token, { publicKey: data.public_key, product: data.product, machineId: data.machine_id, releaseDate: c.release_date, feature: c.feature });
    assert.equal(claims !== null, c.valid, c.name);
  }
});
