import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const react = read("src/components/KnowledgeEditor.tsx");
const menu = read("native/LibManor/KnowledgeRowMenu.cs");

test("dictionary context commands follow the React order and operate on the clicked record", () => {
  const labels = start => [...react.split(start)[1].split("</button>")[0].matchAll(/label: "([^"]+)"/g)].map(m => m[1]);
  const commands = [...menu.matchAll(/ActionItem\(menu, "([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(commands, labels("shownAvatars.map("));
  assert.deepEqual(commands.filter(label => !["アバター詳細へ移動", "素体から外す"].includes(label)), labels("shownBodies.map("));
  assert.match(menu, /var name = row\.Text\("displayName"\);\s*var id = row\.Text\("id"\)/);
  assert.match(menu, /"編集を開く", open\)[^]*?MenuFlyoutSeparator\(\)[^]*?"表示名をコピー", \(\) => CopyLibraryText\("表示名", name\)[^]*?"ID をコピー", \(\) => CopyLibraryText\("ID ", id\)/);
  assert.doesNotMatch(menu, /selected\.|Host\.Send|Request\(/);
});

test("dictionary rows offer only reachable avatar details, existing membership and permitted deletion", () => {
  assert.match(menu, /if \(!body && row\.Flag\("owned"\) && workspace\.State\.Avatars\.Any\(a => a\.Id == id\)\)\s*ActionItem\(menu, "アバター詳細へ移動", detail\)/);
  assert.match(menu, /if \(!body && row\.Text\("baseBody"\) != ""\)\s*ActionItem\(menu, "素体から外す", detach\)/);
  assert.match(menu, /if \(body \|\| !row\.Flag\("isBuiltin"\)\)\s*\{\s*menu\.Items\.Add\(new MenuFlyoutSeparator\(\)\);\s*ActionItem\(menu, "削除", remove\)/);
  assert.match(menu, /menu\.Opening \+=[^]*?menu\.Items\.Clear\(\)[^]*?button\.ContextFlyout = menu/);
  assert.match(menu, /VirtualKey\.Application[^]*?VirtualKey\.F10 && Down\(VirtualKey\.Shift\)[^]*?menu\.ShowAt\(button\)/);
});
