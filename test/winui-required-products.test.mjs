// WorkspaceTests covers the host response. These checks cover the dialog exits
// which belong to WinUI and cannot be instantiated by that console project.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const review = source("PackageReview");

test("required products link only to a current library item in either dependency view", () => {
  const rows = review.slice(review.indexOf("private void AppendDependencies"), review.indexOf("ChooseInspectedPackages"));
  assert.match(rows, /line\.Product is not \{ \} id[\s\S]*?workspace\.State\.Items\.Concat\(workspace\.State\.Worlds\)\.Any\(a => a\.Id == id\)/);
  assert.match(rows, /continue;[\s\S]*?new HyperlinkButton[\s\S]*?choose\(id\)/);
  assert.doesNotMatch(rows, /NavigateUri|Host\.Send|\.Deliver\(/);
  const project = source("ProjectSuggestions");
  assert.match(project, /AppendDependencies\(body, check,[\s\S]*?dialog\.Hide\(\)[\s\S]*?await dialog\.ShowAsync\(\)[\s\S]*?client\.Host == owner\) OpenProduct\(requiredProduct\)/);
});

test("a dependency link exits review without any selected packages and cancels before navigation", () => {
  assert.match(review, /AppendDependencies\(panel, dependencies,[\s\S]*?dialog\.IsPrimaryButtonEnabled = false;[\s\S]*?dialog\.Hide\(\)/);
  assert.match(review, /await ShowReviewDialog[\s\S]*?if \(product != null\) return \(ImportNavigation.End, \[\], product\);[\s\S]*?Selected\(\)/);
  const flow = source("UnityImport").split("await ChooseInspectedPackages")[1];
  assert.match(flow, /requiredProduct = choice\.Product;\s*if \(requiredProduct != null\) return ImportNavigation\.End;[\s\S]*?ProjectTransfer\.Deliver\(/);
  assert.match(flow, /finally\s*\{\s*if \(!finished\)[\s\S]*?await channel\.Send\([^;]*?"cancelReview"[^;]*?requestId[^;]*?;[\s\S]*?client\.Host == owner\) OpenProduct\(requiredProduct\)/);
});
