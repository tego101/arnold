// The version is the same everywhere, and making a release works.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { start } from "./server.mjs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

test("the server, package and changelog agree on the version", async () => {
  assert.equal(JSON.parse(readFileSync("package-lock.json", "utf8")).packages[""].version, version);
  assert.equal(readFileSync("CHANGELOG.md", "utf8").match(/^## (\d\S*)/m)[1], version);
  const s = await start();
  try {
    assert.equal((await s.send("/v1/health")).json.version, version);
    assert.equal((await s.send("/v1/openapi.json")).json.info.version, version);
    // The admin page reads these back before saving, so a missing one would be reset.
    const { id } = (await s.admin("", "POST", { product: "a", burst_seats: 2, active_days_total: 9 })).json;
    const saved = (await s.admin("/" + id)).json;
    assert.deepEqual([saved.burst_seats, saved.active_days_total], [2, 9]);
  } finally { await s.stop(); }
});

test("npm run release moves the notes, sets the version, commits and tags", () => {
  const cwd = mkdtempSync(join(tmpdir(), "arnold-release-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
    const release = (...args) => spawnSync(process.execPath, ["scripts/release.mjs", ...args], { cwd, encoding: "utf8" });
    cpSync("scripts/release.mjs", join(cwd, "scripts/release.mjs"));
    const write = (f, text) => writeFileSync(join(cwd, f), text);
    write("package.json", '{ "version": "1.0.0" }');
    write("package-lock.json", '{ "version": "1.0.0", "packages": { "": { "version": "1.0.0" } } }');
    write("CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n## 1.0.0 - 2020-01-01\n\nFirst.\n");
    git("init", "-q");
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"], ["tag.gpgsign", "false"]]) git("config", k, v);
    git("add", "."); git("commit", "-qm", "x");

    assert.match(release("1.1.0").stderr, /Write what changed/);
    write("CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n- New $& thing.\n\n## 1.0.0 - 2020-01-01\n\nFirst.\n");
    assert.match(release("1.0.0").stderr, /isn't newer/);
    const done = release("1.1.0");
    assert.equal(done.status, 0, done.stderr);
    assert.equal(git("tag"), "v1.1.0");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")).packages[""].version, "1.1.0");
    assert.equal(release("notes", "v1.1.0").stdout, "- New $& thing.\n");
    assert.equal(release("notes", "v1.0.0").stdout, "First.\n");
    assert.match(release("1.2.0").stderr, /Write what changed/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
