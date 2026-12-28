#!/usr/bin/env node
// Zero-dependency CLI for Arnold License Server (Node 22+).
// Env vars: ARNOLD_URL (e.g. https://licenses.example.com), ARNOLD_ADMIN_PATH, ARNOLD_ADMIN_TOKEN.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { verify } from "../clients/js/license.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const sub = args[1];

function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
}
const hasFlag = (name) => args.includes(`--${name}`);

function envOrDie(name) {
  const v = process.env[name]?.trim();
  if (!v) {
    console.error(`Missing environment variable: ${name}`);
    process.exit(1);
  }
  return v;
}

async function adminReq(path, method = "GET", body) {
  const url = envOrDie("ARNOLD_URL").replace(/\/$/, "");
  const slug = envOrDie("ARNOLD_ADMIN_PATH").replace(/^\/|\/$/g, "");
  const token = envOrDie("ARNOLD_ADMIN_TOKEN");
  const r = await fetch(`${url}/${slug}/admin/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({ message: `HTTP ${r.status}` }));
  if (!r.ok) {
    console.error(`Error (${r.status}): ${data.message || JSON.stringify(data)}`);
    process.exit(1);
  }
  return data;
}

function usage() {
  console.log(`Arnold CLI

Usage:
  arnold health                                         Check server & D1 latency
  arnold verify <token> --pub <x> --product <p> --machine <m> [--domain <d>] [--feature <f>]
  arnold metrics                                        Show overview metrics
  arnold licenses list [--q <search>]
  arnold licenses create <product> [--email <e>] [--plan <p>] [--seats <n>] [--prefix <P>]
  arnold licenses get <id>
  arnold licenses rotate <id> [--clear]
  arnold licenses transfer <id> <email> [--rotate]
  arnold releases push <product> <version> [file] [--platform <p>] [--signature <s>] [--plan <p>] [--notes <n>]
  arnold vouchers create <product> [--code <c>] [--uses <n>] [--plan <p>] [--seats <n>] [--days <n>]

Environment:
  ARNOLD_URL          Server origin (e.g. https://arnold.tego.dev)
  ARNOLD_ADMIN_PATH   Secret admin path slug
  ARNOLD_ADMIN_TOKEN  Admin bearer token`);
}

if (!cmd || cmd === "-h" || cmd === "--help") {
  usage();
  process.exit(0);
}

if (cmd === "health") {
  const url = (flag("url") ?? envOrDie("ARNOLD_URL")).replace(/\/$/, "");
  const r = await fetch(`${url}/v1/health`);
  console.log(JSON.stringify(await r.json(), null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (cmd === "verify") {
  const token = args[1];
  const publicKey = flag("pub");
  const product = flag("product");
  const machineId = flag("machine", "*");
  const domain = flag("domain");
  const feature = flag("feature");
  if (!token || !publicKey || !product) {
    console.error("Usage: arnold verify <token> --pub <x> --product <p> [--machine <m>] [--domain <d>] [--feature <f>]");
    process.exit(1);
  }
  const claims = await verify(token, { publicKey, product, machineId, domain, feature });
  if (!claims) {
    console.error("INVALID token");
    process.exit(1);
  }
  console.log(JSON.stringify(claims, null, 2));
  process.exit(0);
}

if (cmd === "metrics") {
  console.log(JSON.stringify(await adminReq("/metrics"), null, 2));
  process.exit(0);
}

if (cmd === "licenses") {
  if (sub === "list") {
    const q = flag("q", "");
    console.log(JSON.stringify(await adminReq(`/licenses?q=${encodeURIComponent(q)}`), null, 2));
  } else if (sub === "create") {
    const product = args[2];
    if (!product) { console.error("product is required"); process.exit(1); }
    const res = await adminReq("/licenses", "POST", {
      product,
      ...(flag("email") ? { email: flag("email") } : {}),
      ...(flag("plan") ? { plan: flag("plan") } : {}),
      ...(flag("seats") ? { max_machines: Number(flag("seats")) } : {}),
      ...(flag("prefix") ? { key_prefix: flag("prefix") } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (sub === "get") {
    console.log(JSON.stringify(await adminReq(`/licenses/${args[2]}`), null, 2));
  } else if (sub === "rotate") {
    console.log(JSON.stringify(await adminReq(`/licenses/${args[2]}/rotate-key`, "POST", { clear_activations: hasFlag("clear") }), null, 2));
  } else if (sub === "transfer") {
    const [, , id, email] = args;
    const rotate = hasFlag("rotate");
    console.log(JSON.stringify(await adminReq(`/licenses/${id}/transfer`, "POST", { email, rotate_key: rotate, clear_activations: rotate }), null, 2));
  } else {
    usage();
    process.exit(1);
  }
  process.exit(0);
}

if (cmd === "releases" && sub === "push") {
  const [, , product, version, maybeFile] = args;
  const filePath = maybeFile && !maybeFile.startsWith("--") ? maybeFile : null;
  if (!product || !version) {
    console.error("Usage: arnold releases push <product> <version> [file] [--platform <p>] [--signature <s>] [--plan <p>]");
    process.exit(1);
  }
  const created = await adminReq("/releases", "POST", {
    product,
    version,
    ...(flag("platform") ? { platform: flag("platform") } : {}),
    ...(flag("signature") ? { signature: flag("signature") } : {}),
    ...(flag("plan") ? { required_plan: flag("plan") } : {}),
    ...(flag("url") ? { download_url: flag("url") } : {}),
    ...(flag("notes") ? { notes: flag("notes") } : {}),
  });
  let artifact = null;
  if (filePath) {
    const url = envOrDie("ARNOLD_URL").replace(/\/$/, "");
    const slug = envOrDie("ARNOLD_ADMIN_PATH").replace(/^\/|\/$/g, "");
    const token = envOrDie("ARNOLD_ADMIN_TOKEN");
    const bytes = readFileSync(filePath);
    const r = await fetch(`${url}/${slug}/admin/api/releases/${created.id}/artifact?filename=${encodeURIComponent(basename(filePath))}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: bytes,
    });
    artifact = await r.json();
    if (!r.ok) {
      console.error(`Artifact upload failed (${r.status}): ${artifact.message || JSON.stringify(artifact)}`);
      process.exit(1);
    }
  }
  console.log(JSON.stringify({ release: created, ...(artifact ? { artifact } : {}) }, null, 2));
  process.exit(0);
}

if (cmd === "vouchers" && sub === "create") {
  const product = args[2];
  if (!product) { console.error("product is required"); process.exit(1); }
  const res = await adminReq("/vouchers", "POST", {
    product,
    ...(flag("code") ? { code: flag("code") } : {}),
    ...(flag("plan") ? { plan: flag("plan") } : {}),
    ...(flag("uses") ? { max_uses: Number(flag("uses")) } : {}),
    ...(flag("seats") ? { max_machines: Number(flag("seats")) } : {}),
    ...(flag("days") ? { valid_days: Number(flag("days")) } : {}),
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

usage();
process.exit(1);
