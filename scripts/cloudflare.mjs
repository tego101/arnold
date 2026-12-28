// Runs Arnold on your Cloudflare account: node scripts/cloudflare.mjs <setup|migrate|deploy|secrets|dev|admin> [domain] [--name "Your Company"]
//
// Your own settings live in deploy.json, which git ignores, so the repo stays the same for everyone.
// Your logo and landing page live in branding/, which git ignores too. See docs/branding.md.
//   { "name": "arnold", "domain": "licenses.example.com", "database_id": "...", "vars": {} }
import { spawnSync } from "node:child_process";
import { lookup, Resolver } from "node:dns/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { basename } from "node:path";
import { isColor, isDomain, wizard } from "./wizard.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const SETTINGS = "deploy.json", SECRETS = ".prod.vars", BRANDING = "branding", ASSETS = ".wrangler/assets";
const [command, ...rest] = process.argv.slice(2);
// Separate files, so a deploy never disturbs a running "npm run dev".
const CONFIG = command === "dev" ? "wrangler.dev.json" : "wrangler.prod.json";
const nameAt = rest.indexOf("--name");
const nameArg = nameAt < 0 ? undefined : rest.splice(nameAt, 2)[1];
const [domainArg] = rest;
let DB = "licenses"; // "database_name" in deploy.json changes it
const stop = (message) => { console.error(`\n${message}`); process.exit(1); };

function wrangler(args, { quiet = false, input, keyboard = false } = {}) {
  const r = spawnSync("npx", ["wrangler", ...args], {
    encoding: "utf8", input: input ?? "", env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    stdio: [keyboard ? "inherit" : "pipe", quiet ? "pipe" : "inherit", quiet ? "pipe" : "inherit"],
    shell: process.platform === "win32",
  });
  return { ok: r.status === 0, out: r.stdout ?? "", all: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const must = (args, options) => {
  const r = wrangler(args, options);
  if (!r.ok) stop(`${r.all}\nStopped: "wrangler ${args.slice(0, 3).join(" ")}" failed. Fix that and run the same command again.`);
  return r;
};

/** Collects the images to publish: Arnold's, or yours from branding/. Returns the vars that go with them. */
function brand(vars = {}) {
  const { HOME_PAGE: home, PORTAL: portal, BRAND_ACCENT: accent, BRAND_NAME: name } = vars;
  if (home && !["portal", "landing", "off"].includes(home) && !home.startsWith("https://")) {
    stop(`HOME_PAGE in ${SETTINGS} must be "portal", "landing", "off" or an https:// address.`);
  }
  if (portal && !["on", "off"].includes(portal)) stop(`PORTAL in ${SETTINGS} must be "on" or "off".`);
  if (accent && !isColor(accent.trim())) {
    stop(`BRAND_ACCENT in ${SETTINGS} must look like "#0a5c40", or "#0a5c40,#4fd1a1" for light and dark mode.`);
  }
  rmSync(ASSETS, { recursive: true, force: true });
  mkdirSync(ASSETS, { recursive: true });
  // With your own name on the pages, Arnold's logo and icons are left out.
  if (!name?.trim()) cpSync("public", ASSETS, { recursive: true });
  if (existsSync(BRANDING)) cpSync(BRANDING, ASSETS, { recursive: true, filter: (f) => basename(f) === BRANDING || !basename(f).startsWith(".") });
  return existsSync(`${BRANDING}/logo.png`) ? { BRAND_LOGO: "1" } : {};
}

/** wrangler.jsonc plus your settings. */
function writeConfig({ local = false } = {}) {
  if (!local && !existsSync(SETTINGS)) stop(`No ${SETTINGS} yet. Run: npm run setup`);
  const mine = existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, "utf8")) : {};
  const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""));
  config.name = mine.name ?? config.name;
  if (!local) {
    DB = mine.database_name ?? DB;
    Object.assign(config.d1_databases[0], { database_name: DB, database_id: mine.database_id });
  }
  config.vars = { ...config.vars, ...mine.vars, ...brand(mine.vars) };
  config.assets.directory = ASSETS;
  if (mine.domain && !local) config.routes = [{ pattern: mine.domain, custom_domain: true }];
  writeFileSync(CONFIG, JSON.stringify(config, null, 2) + "\n");
  return mine;
}

const migrate = () => { writeConfig(); must(["d1", "migrations", "apply", DB, "--remote", "-c", CONFIG]); };
const dev = () => {
  process.on("SIGINT", () => {}); // let wrangler shut down first, then clean up
  writeConfig({ local: true });
  must(["d1", "migrations", "apply", DB, "--local", "-c", CONFIG]);
  wrangler(["dev", "-c", CONFIG, ...rest], { keyboard: true }); // npm run dev -- --port 8790
};
const deploy = () => {
  // A first "npm run deploy" on a fresh clone starts the setup questions.
  if (!existsSync(SETTINGS) && process.stdin.isTTY) return setup();
  writeConfig();
  must(["deploy", "-c", CONFIG]);
};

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

/** Says what is wrong with a Worker name, or null if it is free. Never take over something that is already there. */
function nameProblem(name) {
  const worker = wrangler(["deployments", "list", "--name", name], { quiet: true });
  if (worker.ok) return `You already have a Worker named "${name}".`;
  if (!worker.all.includes("10007")) stop(`${worker.all}\nCouldn't check your Cloudflare account.`);
  return null;
}
/** Asks Cloudflare's DNS directly: asking the system for a new address makes it remember "doesn't exist" for a while. */
async function domainInUse(domain) {
  const dns = new Resolver({ timeout: 3000, tries: 2 });
  dns.setServers(["1.1.1.1", "1.0.0.1"]);
  const missing = (e) => ["ENOTFOUND", "ENODATA"].includes(e.code);
  try { return (await dns.resolve4(domain)).length > 0; } catch (e) {
    if (!missing(e)) return lookup(domain).then(() => true, () => false);
  }
  return dns.resolve6(domain).then((a) => a.length > 0, () => false);
}

/** The first run's choices, from the wizard or from the command line. */
async function choices() {
  const { name } = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""));
  if (process.stdin.isTTY && !domainArg && nameAt < 0) return wizard({ defaultName: name, nameProblem, domainInUse });
  if (nameAt >= 0 && !nameArg?.trim()) stop('Add your name after --name. Example: npm run setup -- licenses.example.com --name "Acme"');
  if (domainArg && !isDomain(domainArg)) stop(`"${domainArg}" isn't a domain. Example: npm run setup -- licenses.example.com`);
  if (domainArg && (await domainInUse(domainArg))) {
    stop(`${domainArg} already points somewhere, and Arnold would replace what's there.\nUse another address, or run "npm run setup" on its own to choose.`);
  }
  const problem = nameProblem(name);
  if (problem) stop(`${problem} Run "npm run setup" on its own to pick another name.`);
  return { name, domain: domainArg, vars: { HOME_PAGE: "portal", ...(nameArg ? { BRAND_NAME: nameArg.trim() } : {}) } };
}

const secret = (name) => readFileSync(SECRETS, "utf8").match(new RegExp(`^${name}=(.+)$`, "m"))?.[1].trim();
function adminUrl() {
  if (!existsSync(SETTINGS) || !existsSync(SECRETS)) stop("Arnold isn't set up here yet. Run: npm run setup");
  const { domain, url } = JSON.parse(readFileSync(SETTINGS, "utf8"));
  if (!domain && !url) stop(`Add your address to ${SETTINGS}: { "url": "https://..." }`);
  return `${domain ? `https://${domain}` : url}/${secret("ADMIN_PATH")}/admin`;
}

/** Opens the admin page signed in, once it answers. */
async function admin() {
  const url = adminUrl(), host = new URL(url).hostname;
  const up = async () => (await domainInUse(host)) && fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
  let ready = await up();
  if (!ready) console.log("\nWaiting for the address to start working...");
  for (let i = 0; !ready && i < 24; i++) { await sleep(5000); ready = await up(); }
  if (!ready) return console.log(`It isn't answering yet, which can happen with a new address. Try "npm run admin" in a few minutes.`);
  console.log("\nOpening your admin page.");
  // The token goes after the #, so it never reaches the network or a server log.
  const link = `${url}#${new URLSearchParams({ token: secret("ADMIN_TOKEN") })}`;
  const [cmd, args] = process.platform === "darwin" ? ["open", [link]]
    : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", link]] : ["xdg-open", [link]];
  if (spawnSync(cmd, args, { stdio: "ignore" }).status !== 0) console.log(`Open it yourself: ${url}\nSign in with ADMIN_TOKEN from ${SECRETS}.`);
}

async function setup() {
  const loggedIn = () => wrangler(["whoami"], { quiet: true }).all.includes("Account ID");
  if (!loggedIn()) {
    if (!process.stdin.isTTY) stop("Log in to Cloudflare first: npx wrangler login");
    console.log("First, log in to Cloudflare. Your browser will open.\n");
    wrangler(["login"], { keyboard: true });
    if (!loggedIn()) stop("You're not logged in to Cloudflare yet. Run the same command to try again.");
  }
  if (existsSync(SETTINGS)) {
    console.log(`Using your existing ${SETTINGS}. To change your name, colors or home page, see docs/branding.md.`);
  } else {
    const chosen = await choices();
    if (!chosen) return;
    const { name, domain, vars, logo } = chosen;
    const list = () => JSON.parse(must(["d1", "list", "--json"], { quiet: true }).out);
    const taken = list().map((d) => d.name);
    if (taken.includes(DB)) DB = `${name}-db`;
    if (taken.includes(DB)) stop(`You already have D1 databases named "licenses" and "${DB}". If one is Arnold's, put it in ${SETTINGS}:\n{ "database_name": "...", "database_id": "..." }`);
    must(["d1", "create", DB], { quiet: true });
    const id = list().find((d) => d.name === DB)?.uuid;
    writeFileSync(SETTINGS, JSON.stringify({ name, ...(domain ? { domain } : {}), database_name: DB, database_id: id ?? "", vars }, null, 2) + "\n");
    if (!id) stop(`The database "${DB}" was created but Cloudflare doesn't list it yet. Wait a minute, add its id to ${SETTINGS}, then run npm run setup again.`);
    if (logo) {
      mkdirSync(BRANDING, { recursive: true });
      cpSync(logo, `${BRANDING}/logo.png`);
    }
  }
  if (!existsSync(SECRETS) && spawnSync(process.execPath, ["scripts/keygen.mjs", SECRETS], { stdio: "inherit" }).status) process.exit(1);
  migrate();
  writeConfig();
  const { out } = must(["deploy", "-c", CONFIG], { quiet: true });
  console.log(out);
  const mine = JSON.parse(readFileSync(SETTINGS, "utf8"));
  const free = out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/)?.[0];
  if (!mine.domain && free) writeFileSync(SETTINGS, JSON.stringify({ ...mine, url: free }, null, 2) + "\n");
  secrets();
  console.log(`
Your licensing server is running. A new address can take a few minutes to start working.

  Admin page   ${adminUrl()}
  Sign in with ADMIN_TOKEN from ${SECRETS}, or run "npm run admin" to open it already signed in.

Next:
  1. Back up ${SECRETS} and ${SETTINGS} in a password manager now. Without them you can't run this server again.
  2. Create a test license on the admin page.
  3. Connect Stripe to sell licenses: docs/stripe.md
  4. Add a landing page or icons: docs/branding.md`);
  if (process.stdin.isTTY) await admin();
}

const commands = { setup, migrate, deploy, secrets, dev, admin };
if (!commands[command]) stop(`Usage: node scripts/cloudflare.mjs <${Object.keys(commands).join("|")}>`);
process.on("exit", () => rmSync(CONFIG, { force: true }));
await commands[command]();
