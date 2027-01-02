import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/UnityOpenDialog.tsx");
const display = read("native/LibManor/InspectionDisplay.cs");
const file = read("native/LibManor/FileInspection.cs");

test("inspection keeps the React editor allowlist and inline path limit", () => {
  const kinds = react.match(/const EDITOR_FINDINGS = new Set\((\[.*?\])\)/);
  assert.ok(kinds);
  const editor = display.match(/row\.Text\("kind"\) is (.*?)\s+\? FindingGroup\.Editor : FindingGroup\.Urgent/);
  assert.ok(editor);
  assert.deepEqual(editor[1].split(" or ").map(kind => JSON.parse(kind)), JSON.parse(kinds[1]));
  const paths = react.match(/const INLINE_PATH_LIMIT = (\d+);/);
  assert.ok(paths);
  assert.ok(display.includes("InlinePathLimit = " + paths[1] + ";"));
});

test("stored reports and the pre-import review share independent, lazy finding details", () => {
  assert.match(file, /InspectionFindings\(card, report\)/);
  assert.match(read("native/LibManor/PackageReview.cs"), /InspectionFindings\(panel, item\)/);
  assert.match(file, /groups\[InspectionDisplay\.FindingGroup\.Urgent\]\) AddFinding\(body, finding\);[\s\S]*?AddGroup\(InspectionDisplay\.FindingGroup\.Editor[\s\S]*?AddGroup\(InspectionDisplay\.FindingGroup\.Info/);
  for (const label of ["要確認 ・ 編集・ビルド時のコード", "参考情報", "残りのパスを表示"]) {
    assert.ok(react.includes(label) && file.includes(label), label);
  }
  assert.match(file, /finding\.RemainingPaths\.Length > 0[\s\S]*?Fold\([\s\S]*?finding\.Omitted > 0/);
  assert.match(file, /section\.Expanding \+= .*content\.Children\.Count == 0/);
});
