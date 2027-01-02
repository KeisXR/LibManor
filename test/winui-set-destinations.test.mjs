import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const picker = read("native/LibManor/SetDestinationPicker.cs");
const react = read("src/assetSets.tsx");

test("created set pin feedback follows the saved state and waits for the host before navigation", () => {
  const created = picker.slice(picker.indexOf("private async Task ShowCreatedSet"));
  assert.match(created, /hint.Text = pinned \? "左の「よく使う項目」に固定しました。" : "固定すると左の「よく使う項目」から開けます。";\s*pin.Content = pinned \? "固定を解除" : "セットを固定"/);
  assert.match(created, /ShowPin\(saved.Pinned\)[^]*?dialog.Closing \+= .*if \(saving\) args.Cancel = true/);
  assert.match(created, /if \(saving \|\| busy\) return;\s*saving = true;\s*pin.IsEnabled = dialog.IsPrimaryButtonEnabled = dialog.IsSecondaryButtonEnabled = false;\s*try[^]*?await Change\(\(\) => client.PinAsync\(saved.Id\)\)/);
  assert.match(created, /updated\?\.Sets.FirstOrDefault\(s => s.Id == saved.Id\) is \{ \} current\)\s*ShowPin\(current.Pinned\);\s*else hint.Text = updated == null \? ErrorNotice.Message/);
  assert.match(created, /finally\s*\{\s*saving = false;\s*dialog.IsPrimaryButtonEnabled = true;\s*pin.IsEnabled = dialog.IsSecondaryButtonEnabled = workspace.State.Sets.Any/);
  assert.match(created, /await dialog.ShowAsync\(\) != ContentDialogResult.Secondary\) return;\s*if \(workspace.State.Sets.Any\(s => s.Id == saved.Id\)\) OpenSet\(saved.Id\)/);
});

test("Card actions open the chooser first without changing right-click or batch actions", () => {
  const menu = read("native/LibManor/ProductMenu.cs");
  assert.match(menu, /if \(cardActions && single\)[\s\S]*?別のセットに追加[\s\S]*?await AddItems\(\[item\]\)[\s\S]*?プレビューで見る/);
  assert.match(read("native/LibManor/Menus.cs"), /RowActions[\s\S]*?cardActions: true/);
  assert.match(read("native/LibManor/AvatarDetailView.cs"), /more.Flyout = ProductMenu\(.*cardActions: true\);\s*preview.ContextFlyout = ProductMenu\(.*fileMatch: fileMatch\);/);
});

test("The chooser shows the React destination hierarchy and never implicitly creates a set", () => {
  for (const label of ["追加先を選ぶ", "セット名・フォルダ名・アバター名で検索", "ピン留め", "追加済み", "＋ 新規セット", "作成して追加"])
    assert.ok(react.includes(label) && picker.includes(label), label);
  assert.match(picker, /workspace.State.Items.Concat\(workspace.State.Worlds\).ToLookup/);
  assert.match(picker, /LibraryPages.Cover\(target.Set,[^\n]*34\)/);
  assert.match(picker, /row.IsEnabled = !target.Added/);
  assert.match(picker, /search.WatchFilter\(Filter\)[\s\S]*?input.Composing[\s\S]*?VirtualKey.Escape/);
  assert.match(picker, /create.Click \+= .*choice.Create = true/);
  assert.match(picker, /if \(!choice.Create && choice.Target == null\) return/);
  assert.doesNotMatch(picker, /BeginEditing\(|EndEditing\(|SelectedIndex|RemoveSetEntries/);
});

test("Explicit single-row picks add directly, batches review missing products, Back restores search and scroll", () => {
  assert.match(picker, /ReferenceEquals\(owner, client\) && ReferenceEquals\(state, workspace.State\)/);
  assert.match(picker, /if \(usedEditor \|\| selected.Length > 1\)[\s\S]*?ReviewSetAddition[\s\S]*?ContentDialogResult.Secondary\) continue[\s\S]*?await AddProductsToSet\(target.Set, target.FolderId, selected, selectionBar: preferEditing\)/);
  assert.match(picker, /target.MissingIds.Length.*件を追加/);
  assert.match(picker, /\(choice.Query, choice.Offset, choice.Rendered\)/);
  assert.match(picker, /list.ChangeView\(null, offset, null, true\)/);
  assert.match(picker, /owner.CreateAsync\(title, ids, avatarIds: avatars.Selected\(\)\)/);
});

test("the selection bar reviews the editing folder even for one product and can change the destination", () => {
  const batch = read("src/components/AssetBatchDialog.tsx");
  assert.match(batch, /c\.editing \?\? targets\[0\]/);
  assert.match(picker, /bool preferEditing = false/);
  assert.match(read("native/LibManor/Inspector.cs"), /AddToSet\([^\n]*await AddItems\(workspace\.Selected, preferEditing: true\)/);
  assert.match(picker, /preferEditing \? destinations\.EditingTarget\(editingSetId, editingFolderId\) : null/);
  assert.match(read("native/LibManor/SetDestinations.cs"), /current is \{ Added: false \} \? current : null/);
  assert.match(read("native/LibManor/ProductSetMenu.cs"), /ほかのセットから選ぶ[\s\S]*?await AddItems\(products\)/);
  assert.match(picker, /new DestinationChoice \{ Target = editing \}\s*: await ChooseDestination[\s\S]*?editing = null;[\s\S]*?ReviewSetAddition\(selected, target, usedEditor\)/);
  assert.match(picker, /editing \? "追加先を変更" : "戻る"/);
  assert.match(picker, /answer != ContentDialogResult\.Primary \|\| !Current\(\)[\s\S]*?target\.Set\.Id != editingSetId \|\| target\.FolderId != editingFolderId[\s\S]*?return;[\s\S]*?await AddProductsToSet/);
});

test("only the selection bar offers open and pin alongside the existing undo route", () => {
  const drag = read("native/LibManor/SetDrag.cs");
  const menus = read("native/LibManor/Menus.cs");
  assert.match(drag, /AddProductsToSet\([^\n]*bool selectionBar = false\)[\s\S]*?SetChangeNotice\([^\n]*selectionBar: selectionBar\)/);
  assert.match(menus, /var saved = selectionBar \? state.Sets.FirstOrDefault\(s => s.Id == state.ChangedId\) : null/);
  assert.match(menus, /editUndo = undo;\s*if \(saved != null\) SelectionAddedNotice\(message, saved\);\s*SyncSetIndicator\(\)/);
  assert.match(menus, /new NoticeCommand\("元に戻す"[\s\S]*?UndoSetChangeAsync\(id, revision\)[\s\S]*?SelectionAddedNotice\(message, saved, revert\);\s*else LiveMessage\(message, actions: \[revert\]\)/);
  assert.match(picker, /selected.Length == 1 && preferEditing\)\s*SelectionAddedNotice[\s\S]*?else await ShowCreatedSet/);
  const notice = picker.slice(picker.indexOf("private void SelectionAddedNotice"), picker.indexOf("private async Task ShowCreatedSet"));
  assert.match(notice, /OpenSet\(id\);\s*if \(revert != null\) LiveMessage\(message, actions: \[revert\]\)/);
  assert.match(notice, /ReadOnly: false[\s\S]*?current.Pinned != pinned[\s\S]*?return;[\s\S]*?var previous = editUndo;[\s\S]*?client.PinAsync\(id\)[\s\S]*?editUndo = previous;\s*SyncSetIndicator\(\)/);
  assert.match(notice, /revert == null \? null : revert with \{ Label = "追加を元に戻す" \}/);
  assert.match(notice, /new\("セットを開く", Open\), new\(pinned \? "固定を解除" : "セットを固定", Pin\)[\s\S]*?commands.Add\(revert\)/);
});
