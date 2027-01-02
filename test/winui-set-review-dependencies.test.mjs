// The host determines which products are missing. The dialog only annotates
// those results with checked packages and must never reclassify a dependency.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const review = read("native/LibManor/PackageReview.cs");
const rows = review.slice(review.indexOf("private void AppendDependencies"), review.indexOf("ChooseInspectedPackages"));

test("a required product matches by BOOTH ID and keeps every original package number across risk sorting", () => {
  const react = read("src/components/AssetSetImportViews.tsx");
  assert.match(react, /selectedBoothIds\.has\(need\.boothId\).*このセットの選択に含まれています/);
  assert.match(review, /if \(setPackages\?\.Length != expected\) setPackages = null;[\s\S]*?new SetReviewSelection\(setPackages, chosen\)/);
  assert.match(rows, /ProjectTransfer\.DependencyLines\(check\)[\s\S]*?line\.Product is not \{ \} id[\s\S]*?if \(selection == null\) continue;/);
  assert.match(rows, /Enumerable\.Range\(0, setPackages\.Length\)\.Where\(i => setPackages\[i\]\.Product == id\)/);
  assert.match(rows, /DisplayEntry\(setPackages\[i\]\.Title\)[\s\S]*?Index: i, Name: .*#\{i \+ 1\}.*DisplayEntry\(setPackages\[i\]\.Label\)/);
  assert.match(rows, /matches\.Where\(m => selection\.Chosen\[m\.Index\]\)\.Select\(m => m\.Name\)\.ToArray\(\)/);
  assert.match(rows, /このセットの選択に含まれています。.*string\.Join\("\\n", selected\)/);
  assert.doesNotMatch(rows, /\.Path(Key)?\b|\.Selected\b|\.Recommended\b|\.Chosen\[.*?\]\s*=|\.Deliver\(|Host\.Send/);
});

test("the initial review and every checkbox change restore the library link only when the last matching choice is removed", () => {
  assert.match(review, /ProjectTransfer\.InitiallyChecked\(item\) &&\s*\(!bundled\.ContainsKey\(i\) \|\| ExplicitlyIncluded\(i\)\)[\s\S]*?new SetReviewSelection\(setPackages, chosen\)/);
  assert.match(review, /void RefreshChecks\(\)[\s\S]*?setSelection\?\.Refresh\?\.Invoke\(\);[\s\S]*?chosen\[i\] = check\.IsChecked == true && ProjectTransfer\.CanSend\(item\);\s*RefreshChecks\(\)/);
  assert.match(review, /!useAssociation && dependencies\.ValueKind == JsonValueKind\.Object[\s\S]*?AppendDependencies\(panel, dependencies,[\s\S]*?reviewing: true, selection: setSelection/);
  assert.match(rows, /workspace\.State\.Items\.Concat\(workspace\.State\.Worlds\)\.Any\(a => a\.Id == id\)[\s\S]*?link\.Click \+= .*choose\(id\);[\s\S]*?original = link;/);
  assert.match(rows, /selection\.Refresh \+= [\s\S]*?original\.Visibility = If\(selected\.Length == 0\);\s*included\.Visibility = If\(selected\.Length > 0\)/);
  assert.match(rows, /warning\.Visibility = If\(links\.Any\(link => link\.Visibility == Visibility\.Visible\)\);\s*selection\.Refresh\?\.Invoke\(\);/);
});
