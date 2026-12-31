// Makes a release: node scripts/release.mjs <version>. Nothing is pushed.
// node scripts/release.mjs notes <version> prints that version's changelog, for the GitHub release.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const stop = (message) => { console.error(message); process.exit(1); };
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const number = (v) => v.split(".").reduce((n, part) => n * 1e5 + Number(part), 0);

const log = readFileSync("CHANGELOG.md", "utf8");
const section = (name) => log.split(/^## /m).find((s) => s.startsWith(name + "\n") || s.startsWith(name + " "))?.replace(/^.*\n/, "").trim();

const [first, second] = process.argv.slice(2);
if (first === "notes") {
  const notes = section((second ?? "").replace(/^v/, ""));
  if (!notes) stop(`CHANGELOG.md has nothing for ${second}.`);
  console.log(notes);
} else {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  if (!/^\d+\.\d+\.\d+$/.test(first ?? "")) stop(`Which version? This is ${pkg.version}. For example: npm run release -- 9.9.9`);
  if (number(first) <= number(pkg.version)) stop(`${first} isn't newer than ${pkg.version}.`);
  if (!section("Unreleased")) stop('Write what changed under "## Unreleased" in CHANGELOG.md first.');
  if (git("status", "--porcelain", "--", ".", ":!CHANGELOG.md")) stop("Commit your other changes first.");
  if (git("tag", "--list", `v${first}`)) stop(`v${first} already exists.`);

  writeFileSync("CHANGELOG.md", log.replace("## Unreleased\n", () => `## Unreleased\n\n## ${first} - ${new Date().toISOString().slice(0, 10)}\n`));
  for (const file of ["package.json", "package-lock.json"]) {
    const json = JSON.parse(readFileSync(file, "utf8"));
    json.version = first;
    if (json.packages) json.packages[""].version = first;
    writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
  }
  git("add", "CHANGELOG.md", "package.json", "package-lock.json");
  git("commit", "-m", `Release ${first}`);
  git("tag", "-a", `v${first}`, "-m", `Arnold ${first}`);
  console.log(`Made v${first}. To publish it: git push origin main v${first}`);
}
