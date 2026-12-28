// Writes fresh secrets to a vars file: node scripts/keygen.mjs [.dev.vars]
import { generateKeyPairSync, randomBytes, randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";

const file = process.argv[2] ?? ".dev.vars";
const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
// Like a short cuid: a letter, then lower case letters and digits.
const adminPath = Array.from({ length: 6 }, (_, i) => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(i ? 36 : 26)]).join("");
const text = `LICENSE_PRIVATE_KEY='${JSON.stringify(jwk)}'
KEY_SECRET=${randomBytes(32).toString("base64url")}
ADMIN_TOKEN=${randomBytes(24).toString("base64url")}
ADMIN_PATH=${adminPath}
STRIPE_SECRET_KEY=sk_replace_me
STRIPE_WEBHOOK_SECRET=whsec_replace_me
`;
try {
  // "wx" refuses to overwrite: losing these secrets would invalidate every key already sold.
  writeFileSync(file, text, { flag: "wx", mode: 0o600 });
} catch (e) {
  if (e.code !== "EEXIST") throw e;
  console.error(`${file} already exists. Delete it yourself if you really want new secrets.`);
  process.exit(1);
}
console.log(`Wrote ${file}. Now fill in the two Stripe values.
Public key to embed in your app (x): ${jwk.x}
Admin page: /${adminPath}/admin`);
