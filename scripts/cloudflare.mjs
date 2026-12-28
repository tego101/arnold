// Runs Arnold on your Cloudflare account: node scripts/cloudflare.mjs <setup|migrate|deploy|secrets> [domain]
//
// Your own settings live in deploy.json, which git ignores, so the repo stays the same for everyone:
//   { "name": "arnold", "domain": "licenses.example.com", "database_id": "...", "vars": {} }
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SETTINGS = "deploy.json", CONFIG = "wrangler.prod.json", SECRETS = ".prod.vars", DB = "licenses";
const [command, domainArg] = process.argv.slice(2);
const stop = (message) => { console.error(`\n${message}`); process.exit(1); };

function wrangler(args, { quiet = false, input } = {}) {
  const r = spawnSync("npx", ["wrangler", ...args], {
    encoding: "utf8", input: input ?? "", env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    stdio: ["pipe", quiet ? "pipe" : "inherit", quiet ? "pipe" : "inherit"],
    shell: process.platform === "win32",
  });
  return { ok: r.status === 0, out: r.stdout ?? "", all: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const must = (args, options) => {
  const r = wrangler(args, options);
  if (!r.ok) stop(`${r.all}\nStopped: "wrangler ${args.slice(0, 3).join(" ")}" failed. Fix that and run the same command again.`);
  return r;
};

/** wrangler.jsonc plus your settings. */
function writeConfig() {
  if (!existsSync(SETTINGS)) stop(`No ${SETTINGS} yet. Run: npm run setup`);
  const mine = JSON.parse(readFileSync(SETTINGS, "utf8"));
  const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""));
  config.name = mine.name ?? config.name;
  config.d1_databases[0].database_id = mine.database_id;
  config.vars = { ...config.vars, ...mine.vars };
  if (mine.domain) config.routes = [{ pattern: mine.domain, custom_domain: true }];
  writeFileSync(CONFIG, JSON.stringify(config, null, 2) + "\n");
  return mine;
}

const migrate = () => { writeConfig(); must(["d1", "migrations", "apply", DB, "--remote", "-c", CONFIG]); };
const deploy = () => { writeConfig(); must(["deploy", "-c", CONFIG]); };

function secrets() {
  writeConfig();
  if (!existsSync(SECRETS)) stop(`No ${SECRETS} yet. Run: npm run setup`);
  // Placeholders are public knowledge, so they must never go live.
  const lines = readFileSync(SECRETS, "utf8").split("\n").filter((l) => /^\w+=/.test(l));
  const real = lines.filter((l) => !l.includes("replace_me"));
  must(["secret", "bulk", "-c", CONFIG], { input: real.join("\n") + "\n" });
  const missing = lines.filter((l) => l.includes("replace_me")).map((l) => l.split("=")[0]);
  if (missing.length) console.log(`\nStill to fill in, in ${SECRETS}: ${missing.join(", ")}. Then run: npm run secrets`);
}

function setup() {
  if (!wrangler(["whoami"], { quiet: true }).all.includes("Account ID")) stop("Log in to Cloudflare first: npx wrangler login");
  if (existsSync(SETTINGS)) {
    console.log(`Using your existing ${SETTINGS}.`);
  } else {
    if (domainArg && !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(domainArg)) stop(`"${domainArg}" isn't a domain. Example: npm run setup -- licenses.example.com`);
    // Never take over something that is already there.
    const { name } = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""));
    const worker = wrangler(["deployments", "list", "--name", name], { quiet: true });
    if (worker.ok) stop(`You already have a Worker named "${name}". Change "name" in wrangler.jsonc and try again.`);
    if (!worker.all.includes("10007")) stop(`${worker.all}\nCouldn't check your Cloudflare account.`);
    const list = () => JSON.parse(must(["d1", "list", "--json"], { quiet: true }).out);
    if (list().some((d) => d.name === DB)) {
      stop(`You already have a D1 database named "${DB}". If it is Arnold's, put its id in ${SETTINGS}:\n{ "database_id": "..." }`);
    }
    must(["d1", "create", DB], { quiet: true });
    const id = list().find((d) => d.name === DB)?.uuid;
    if (!id) stop("The database was created but Cloudflare doesn't list it yet. Wait a minute, then add its id to deploy.json.");
    writeFileSync(SETTINGS, JSON.stringify({ name, ...(domainArg ? { domain: domainArg } : {}), database_id: id }, null, 2) + "\n");
  }
  if (!existsSync(SECRETS) && spawnSync(process.execPath, ["scripts/keygen.mjs", SECRETS], { stdio: "inherit" }).status) process.exit(1);
  migrate();
  deploy();
  secrets();
  const path = readFileSync(SECRETS, "utf8").match(/^ADMIN_PATH=(.+)$/m)?.[1];
  const { domain } = JSON.parse(readFileSync(SETTINGS, "utf8"));
  console.log(`\nArnold is running. Admin page: ${domain ? `https://${domain}` : "<the workers.dev address above>"}/${path}/admin
Sign in with ADMIN_TOKEN from ${SECRETS}, and back that file up in a password manager now.`);
}

const commands = { setup, migrate, deploy, secrets };
if (!commands[command]) stop(`Usage: node scripts/cloudflare.mjs <${Object.keys(commands).join("|")}>`);
process.on("exit", () => rmSync(CONFIG, { force: true }));
commands[command]();
