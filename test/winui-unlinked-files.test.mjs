import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const native = read("UnlinkedFiles");
const model = read("UnlinkedPage");
const react = readFileSync(new URL("../src/components/UnlinkedFiles.tsx", import.meta.url), "utf8");

test("unlinked rows support immediate candidates and explicit alternative targets", () => {
  for (const label of ["別の商品を選ぶ", "商品を選ぶ", "選択した商品に結び付ける", "フルパスをコピー", "ファイル名をコピー"]) {
    assert.ok(react.includes(label) && native.includes(label));
  }
  assert.match(native, /products.TryGetValue\(file.Candidate, out var candidate\)[\s\S]*?Link\(file, candidate\)/);
  assert.match(native, /list.SelectedIndex = selected == null \? -1 : Array.IndexOf\(visible, selected\);\s*apply.IsEnabled = list.SelectedIndex >= 0/);
  assert.match(model, /!p.Flag\("excluded"\)[\s\S]*?search.Matches\(p.Label\)\).Skip\(offset\).Take\(limit\)/);
  assert.match(native, /if \(working \|\| closed \|\| !Current\(\)\) return;/);
  assert.doesNotMatch(native, /PickOne\(|Process.Start/);
});

test("the inline picker restores each surviving row's draft without stealing focus", () => {
  assert.match(react, /setPicking\(\(open\) => !open\)[\s\S]*?key=\{file.path\}/);
  assert.match(native, /new Dictionary<UnlinkedEntry, UnlinkedPicker>[\s\S]*?!updated.StillListed\(entry\)[\s\S]*?drafts.Remove\(entry\)/);
  assert.match(native, /if \(focus\) query.Loaded[\s\S]*?Expand\(draft, true\)[\s\S]*?saved.Expanded\) Expand\(saved, false\)/);
  assert.match(native, /refreshProducts: true[\s\S]*?if \(refreshProducts\)[\s\S]*?UnlinkedProduct.Options\(await Request\("managed"\)\)/);
  assert.match(native, /draft.Selected is \{ \} selected && query.Text == draft.Query\) Run\(\(\) => Link\(file, selected\)/);
});

test("product pages reach beyond the first thirty hits and restart on a committed search", () => {
  assert.match(model, /Limit = 30[\s\S]*?UnlinkedProduct.Search\(options, text, offset, Limit \+ 1\)/);
  assert.match(native, /back.Click[\s\S]*?draft.Offset - UnlinkedPicker.Limit[\s\S]*?more.Click[\s\S]*?draft.Offset \+ UnlinkedPicker.Limit/);
  assert.match(native, /query.WatchFilter\(text => Filter\(text, 0\)\);\s*Filter\(draft.Query, draft.Offset\)/);
  assert.match(native, /選べる商品がありません[\s\S]*?該当する商品がありません/);
});

test("keep the organizer open and go back from a now empty last page", () => {
  assert.match(native, /Move\(page.Previous\)[\s\S]*?Move\(page.Next\)/);
  assert.match(native, /updated.Last < offset\) updated = await Read\(updated.Last\)/);
  assert.match(native, /fresh.StillListed\(file\)[\s\S]*?return;\s*}\s*await owner.Send[\s\S]*?"link"[\s\S]*?await Move\(page.Offset, true\);[\s\S]*?await ReloadLive\(\)/);
  assert.match(native, /"revealPath", \["path"\] = file.Path/);
});

test("a suggestion alone never authorizes a Unity import", () => {
  assert.match(native, /await Request\("files", product.Id\)[\s\S]*?file.UnitySource\(product.Id, files\)[\s\S]*?FileLink\("Unityで開く"/);
  assert.match(native, /await dialog.ShowAsync\(\)[\s\S]*?ResolvePanelFile\(product.Id, source.DiskPath, source\)[\s\S]*?UnityImport\(product.Id, source.DiskPath, source.Stamp/);
  assert.doesNotMatch(native, /UnityImport\(file.Candidate/);
  assert.match(read("PanelFiles"), /var selected = matches is \[var only\] \? only : entryName;[\s\S]*?var match = await ResolvePanelFile\(id, path, expected\)[\s\S]*?await UnityImport\(id, path,[\s\S]*?selected,[\s\S]*?origin: origin, edition: FileEdition.From\(title, match\), archiveMatches: subset/);
});

test("open preserves the list and always reviews a standalone Unity package without choosing a product", () => {
  assert.match(react, /onOpenFile\(file\)/);
  assert.match(native, /Add\("開く"[\s\S]*?file.IsPackage[\s\S]*?dialog.Hide\(\);\s*return;[\s\S]*?file.OpenRequest\("local"\)/);
  assert.match(native, /while \(true\)[\s\S]*?dialog.ShowAsync\(\)[\s\S]*?file.OpenRequest\("packages"\)[\s\S]*?ProjectTransfer.SinglePackage[\s\S]*?file.OpenRequest\("inspect"\)[\s\S]*?InspectAndDeliver[\s\S]*?allowDirect: false, useAssociation: true/);
});

test("choosing one material preserves the destination and requires the final button", () => {
  const picker = read("UnityArchivePicker");
  const one = picker.split('LiveButton("この1件のみ選択"')[1].split("shortcut.IsEnabled")[0];
  assert.match(one, /TrySelectOnlyMaterial\(index\)/);
  assert.doesNotMatch(one, /Hide\(|OpenOne\(|UnityImport\(/);
});
