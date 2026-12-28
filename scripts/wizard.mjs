// The questions "npm run setup" asks the first time. It only collects answers: nothing is created here.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";

export const isDomain = (s) => /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(s);
export const isColor = (s) => /^#[0-9a-f]{6}(\s*,\s*#[0-9a-f]{6})?$/i.test(s);

/** What a person might type or drag in: quotes, escaped spaces, ~ */
const cleanPath = (s) => s.replace(/^(['"])(.*)\1$/, "$2").replace(/\\ /g, " ").replace(/^~(?=\/)/, homedir());

/**
 * checks.nameProblem(name) and checks.domainInUse(domain) look at the real account and DNS.
 * Returns null if the person decides not to go ahead.
 */
export async function wizard({ defaultName, nameProblem, domainInUse }) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const quit = () => { console.log("\n\nStopped. Nothing was created."); process.exit(1); };
  rl.on("SIGINT", quit);
  let finished = false;
  rl.on("close", () => { if (!finished) quit(); });

  /** Asks until check() returns no problem. */
  const ask = async (question, { fallback = "", check = () => null, clean = (s) => s } = {}) => {
    for (;;) {
      const answer = clean((await rl.question(`${question}${fallback ? ` [${fallback}]` : ""}: `)).trim() || fallback);
      const problem = await check(answer);
      if (!problem) return answer;
      console.log(`  ${problem}`);
    }
  };
  const yes = async (question, fallback) => {
    const a = await ask(`${question} (${fallback ? "Y/n" : "y/N"})`, { check: (s) => (/^(y|yes|n|no|)$/i.test(s) ? null : "Please answer y or n.") });
    return a ? /^y/i.test(a) : fallback;
  };
  const choose = async (question, options) => {
    console.log(`\n${question}`);
    options.forEach(([, label], i) => console.log(`  ${i + 1}. ${label}`));
    const n = await ask("Choose", { fallback: "1", check: (s) => (options[Number(s) - 1] ? null : `Type a number from 1 to ${options.length}.`) });
    return options[Number(n) - 1][0];
  };

  console.log("\nLet's set up your licensing server. Press Enter to accept a default, or Ctrl+C to stop.\nNothing is created until you confirm at the end.\n");

  const vars = {};
  const brand = await ask("1. Your company or product name, shown to customers", { check: (s) => (s ? (s.length > 60 ? "Please keep it under 60 characters." : null) : "Please type a name.") });
  vars.BRAND_NAME = brand;

  console.log("\n2. Web address. Use a domain or subdomain that is on your Cloudflare account,\n   or leave it empty for a free workers.dev address.");
  let domain;
  for (;;) {
    domain = await ask("   Address, like licenses.example.com", {
      clean: (s) => s.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase(),
      check: (s) => (!s || isDomain(s) ? null : "That isn't a domain. Example: licenses.example.com"),
    });
    if (!domain || !(await domainInUse(domain))) break;
    console.log(`  ${domain} already points somewhere. Arnold would replace what's there.`);
    if (await yes("  Use it anyway?", false)) break;
  }

  vars.HOME_PAGE = await choose("3. What should people see when they open that address?", [
    ["portal", "Your customer portal, where buyers manage their license"],
    ["redirect", "Your own website (redirect)"],
    ["off", "Nothing"],
  ]);
  if (vars.HOME_PAGE === "redirect") {
    vars.HOME_PAGE = await ask("   Your website", {
      clean: (s) => (s && !/^https?:\/\//i.test(s) ? `https://${s}` : s),
      check: (s) => (s.startsWith("https://") && URL.canParse(s) ? null : "It must start with https://"),
    });
  }
  if (vars.HOME_PAGE !== "portal" && !(await yes("\n   Keep the customer portal at /portal?", true))) vars.PORTAL = "off";

  const color = await ask("\n4. Brand color, like #0a5c40 (optional)", { check: (s) => (!s || isColor(s) ? null : "Use the form #0a5c40. Add a second after a comma for dark mode.") });
  if (color) vars.BRAND_ACCENT = color;
  const logo = await ask("5. Path to a square PNG logo (optional)", {
    clean: cleanPath, check: (s) => (!s ? null : !/\.png$/i.test(s) ? "It has to be a .png file." : existsSync(s) ? null : "There's no file at that path."),
  });

  // Only comes up when the usual name is taken.
  let name = defaultName;
  const problem = await nameProblem(name);
  if (problem) {
    console.log(`\n${problem}\nIf that is your Arnold, press Ctrl+C and restore deploy.json and .prod.vars from your backup instead.`);
    name = await ask("Name for this one on Cloudflare", {
      fallback: `${defaultName}-licenses`,
      check: async (s) => (/^[a-z0-9]([a-z0-9-]{0,52}[a-z0-9])?$/.test(s) ? await nameProblem(s) : "Use lower case letters, numbers and dashes."),
    });
  }

  const home = vars.HOME_PAGE === "portal" ? "the customer portal" : vars.HOME_PAGE === "off" ? "nothing" : vars.HOME_PAGE;
  console.log(`
Ready to create this on your Cloudflare account:
  Name on the pages    ${brand}
  Address              ${domain || "a free workers.dev address"}
  Home page            ${home}
  Customer portal      ${vars.PORTAL === "off" ? "off" : "on"}
  Color and logo       ${color || "default color"}, ${logo ? "your logo" : "no logo"}
  Cloudflare Worker    ${name}, with its own database
  Admin page           behind a random 6-character address, shown at the end
`);
  const go = await yes("Create it?", true);
  finished = true;
  rl.close();
  if (!go) { console.log("Nothing was created."); return null; }
  return { name, domain, vars, logo };
}
