import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("the public Cargo graph needs no private history repository, even for dependency resolution", () => {
  for (const file of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]) {
    assert.doesNotMatch(read(file), /libmanor-history|experimental-local-history|vrc-get-vpm/);
  }
});

test("the separate Windows history build pins the same engine in its manifest and lock", () => {
  const additions = read("scripts/local-history/history.toml");
  const lock = read("scripts/local-history/Cargo.lock");
  const rev = additions.match(/^rev = "([0-9a-f]{40})"\r?$/m)?.[1];
  assert.ok(rev);
  const url = "https://github.com/KeisXR/libmanor-history";
  assert.ok(additions.includes('git = "' + url + '"'));
  assert.ok(lock.includes("git+" + url + "?rev=" + rev + "#" + rev + '"'));
  assert.doesNotMatch(additions, /test-hooks/);
});

test("the local history lock follows the desktop package version", () => {
  const appVersion = JSON.parse(read("package.json")).version;
  const history = read("scripts/local-history/Cargo.lock");
  assert.equal(history.match(/^name = "tauri-app"\r?\nversion = "([^"]+)"/m)?.[1], appVersion);
});
