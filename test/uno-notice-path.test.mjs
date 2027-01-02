import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { projectAssetsPath } from "../scripts/uno/notices.mjs";

const project = resolve("native", "LibManor");

test("notices use the project obj directory even when only binary output is redirected", () => {
  for (const env of [{}, { BaseOutputPath: "some/bin/" }, { BaseIntermediateOutputPath: "" }]) {
    assert.equal(projectAssetsPath(project, env), join(project, "obj", "project.assets.json"));
  }
});

test("notices use the same redirected intermediate directory as NuGet", () => {
  const cache = process.platform === "win32" ? "R:/LM81" : "/tmp/LM81";
  const env = { BaseOutputPath: cache + "/bin/", BaseIntermediateOutputPath: cache + "/obj/" };
  assert.equal(projectAssetsPath(project, env), join(cache, "obj", "project.assets.json"));
  assert.equal(projectAssetsPath(project, { BaseIntermediateOutputPath: "../試用版 cache/obj" }),
    resolve(project, "..", "試用版 cache", "obj", "project.assets.json"));
});
