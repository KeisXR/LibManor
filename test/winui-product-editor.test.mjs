// WinUI intent checks for the single-product editor. The Rust tests own
// classification, optimistic concurrency and the actual database transaction.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const ui = read("native/LibManor/ProductEditor.cs");
const editor = ui.slice(ui.indexOf("private async Task EditProductClassification"));
const react = read("src/components/ProductEditDialog.tsx");
const search = read("src/avatarSearch.ts");
const host = read("src-tauri/src/uno_host.rs");

function ordered(source, ...parts) {
  let cursor = 0;
  for (const part of parts) {
    const at = source.indexOf(part, cursor);
    assert.notEqual(at, -1, part);
    cursor = at + part.length;
  }
}

test("one product editor follows the 2.x controls and keeps actions outside the scroller", () => {
  for (const text of ["分類を編集", "BOOTH を開く", "カテゴリ", "ジャンル", "汎用", "商品の対応範囲",
    "所持アバターのみ", "選択済みのみ", "名前・別名で絞り込み", "購入した対応版", "保存"])
    assert.ok(react.includes(text) && ui.includes(text), text);
  ordered(editor, 'Request("product", asset.Id)', 'item.Text("boothId") != asset.Id', 'item.Text("revision") == ""',
    'Request("knowledge")', "new ScrollViewer", 'Prompt("分類を編集", scroll, "保存")', "ContentDialogButton.None",
    "AssetRow.Artwork(asset, 64)", "ProductClassificationFields(", 'Content = "汎用"', "ProductAvatarFields(",
    "scroll.MaxHeight", "scope.MaxHeight = editions.MaxHeight", "SizeChanged += Resize", "SizeChanged -= Resize");
  assert.doesNotMatch(ui, /thumbnailUrl|thumbnailPath|\["op"\] = "(?:owned|avatarSave|classify)"|workspace\.Selected/);
});

test("automatic genre, fixed genre, category and generic scope have independent patch semantics", () => {
  ordered(ui, 'Genre = item.Flag("genreLocked") ? item.Text("genre") : ""', "JsonObject Changes()",
    'Category != "" && Category != item.Text("category")', 'if (changedCategory) changes["category"] = Category',
    'if (Genre != "")', 'Genre != initialGenre || changedCategory', 'changes["genre"] = Genre',
    'else if (initialGenre != "" || changedCategory) changes["resetGenre"] = true',
    'if (Generic != item.Flag("isGeneric")) changes["isGeneric"] = Generic',
    'if (!Scope.SetEquals(SavedAvatarModel.Strings(item, "linkedAvatarIds")))', 'changes["avatarIds"]',
    'Mode != initial.Text("mode") || !Editions.SetEquals', 'changes["purchasedEditions"]');
  ordered(ui, 'item.Rows("categories")', 'draft.Category == ""', "未分類", 'Rows("genres")',
    '!item.Flag("genreLocked")', "自動（いまは", 'if (!values.Any(g => g.Key == draft.Genre))', "現在のジャンル", 'else draft.Genre = ""',
    "category.SelectionChanged", "draft.Category =", "DrawGenres()", "genre.SelectionChanged", "draft.Genre =");
});

test("avatar bodies keep the same genre choices as React and Rust, with a visible explanation for that category only", () => {
  assert.match(read("src/types.ts"), /function genresForCategory\([^]*?category === "world" \? WORLD_GENRES : ASSET_GENRES/);
  assert.match(read("native/domain/src/genre.rs"), /pub fn genres\(category: Category\)[^]*?category == Category::World[^]*?WORLD_GENRES[^]*?else[^]*?ASSET_GENRES/);
  const fields = ui.slice(ui.indexOf("private static Grid ProductClassificationFields"), ui.indexOf("private static double ProductAvatarScore"));
  ordered(fields, "アバターのジャンルはアセットと共通です。", "void DrawGenres()",
    'bodyHint.Visibility = If(draft.Category == "avatar")', "AutomationProperties.SetHelpText(genre",
    'categories[category.SelectedIndex].Rows("genres")', "values.AddRange(current.Select",
    "category.SelectionChanged", "draft.Category =", "DrawGenres()", "Grid.SetColumnSpan(bodyHint, 2)");
  assert.doesNotMatch(fields, /genre.IsEnabled = false|draft.Category == "avatar"\) draft.Genre/);
});

test("ownership has a separate confirmation and never implicitly saves or discards edits on cancellation or failure", () => {
  assert.match(react, /const showOwn = product.category === "avatar"[^]*showOwn &&[^]*?markOwned\(\)[^]*?所持アバターにする/);
  ordered(editor, "CatalogDisplay.ShowOwnedAction(item)", 'if (canMarkOwned) dialog.SecondaryButtonText = "所持アバターにする"',
    "await dialog.ShowAsync()", "var changes = draft.Changes()", "answer == ContentDialogResult.Secondary && canMarkOwned",
    "if (changes.Count > 1)", "保存していない変更は破棄されます", 'ConfirmLive("所持アバターにしますか？"',
    "変更を破棄して登録", "if (owner != client.Host) return;", "if (!confirmed) continue;",
    'await Request("markOwnedAvatar", asset.Id)', "catch (InvalidOperationException ex)", "error.IsOpen = true;", "continue;",
    "if (owner != client.Host) return;", "await ReloadLive()", "所持アバターにしました。", "return;",
    "answer != ContentDialogResult.Primary", '["op"] = "productUpdate"');
  const own = editor.slice(editor.indexOf("answer == ContentDialogResult.Secondary"), editor.indexOf("answer != ContentDialogResult.Primary"));
  assert.doesNotMatch(own, /Host\.Send\(|productUpdate|avatarSave|draft\.\w+/);
});

test("avatar search defers IME input and clears the query before Escape can close the editor", () => {
  ordered(ui, "var input = query.WatchFilter()", "string needle = input.Text.Trim()", "input.Changed += _ => DrawScope()",
    "query.PreviewKeyDown", "input.Composing", "VirtualKey.Escape", 'input.Text == ""', "e.Handled = true;", 'query.Text = ""');
  assert.doesNotMatch(ui, /query.TextChanged|draft.Scope.Clear\(\)/);
});

test("search ranks names and aliases, labels loose matches and never changes hidden selections", () => {
  for (const threshold of ["0.75", "0.3", "0.92"]) assert.ok(search.includes(threshold));
  ordered(ui, "name == query", "StartsWith(query", "return .92", "Contains(query", "return .75",
    "query.EnumerateRunes()", "name.EnumerateRunes()", "counts[pair]--", "Math.Min(.74, 2d * overlap");
  ordered(ui, 'Strings(a, "aliases").Prepend(name)', 'a.Flag("owned")', "void DrawScope()",
    "owned.IsChecked != true || a.Owned", "selected.IsChecked != true || draft.Scope.Contains(a.Id)",
    "a.Names.Max(n => ProductAvatarScore(needle, n))", "m.Score >= .30", "OrderByDescending(m => m.Score)",
    "AppendBatch(options", "row.Score < .75", "名前が似ている候補です。一致するか確認してください。");
  assert.doesNotMatch(ui, /Scope\.Clear\(|Scope\s*=\s*visible/);
});

test("specific editions keep removable out-of-scope choices without mutating avatar ownership", () => {
  for (const label of ["購入情報から判定", "個別の対応版を指定", "全対応版セット・1版で全アバター対応",
    "対応版未設定", "対応範囲外です。選択を外すことをおすすめします。", "アバター本体の所持は変わりません。"])
    assert.ok(react.includes(label) && ui.includes(label), label);
  ordered(ui, '["auto", "specific", "all", "unknown"]', "draft.Scope.Contains(a.Id) || draft.Editions.Contains(a.Id)",
    'draft.Mode == "specific" && candidates.Length > 0', "outside = !draft.Scope.Contains(avatar.Id)",
    "ProductAvatarOption(avatar, draft.Editions", "if (outside) DrawEditions()", "mode.SelectionChanged",
    "draft.Editions.Clear()", "DrawEditions()", 'draft.Mode == "specific" && draft.Editions.Count == 0',
    "dialog.IsPrimaryButtonEnabled = !missingEdition");
});

test("cancel, Escape and refresh guard the same draft, and failed saves preserve it", () => {
  ordered(editor, 'LiveButton("読み直す"', "reload = true; dialog.Hide()", "await dialog.ShowAsync()",
    "var changes = draft.Changes()", "answer != ContentDialogResult.Primary", "changes.Count > 1 && !await ConfirmLive(",
    "変更を捨てて閉じますか？", "continue;", "if (reload) break;", "return;", "changes.Count == 1", "await Host.Send(",
    '["op"] = "productUpdate"', '["revision"] = item.Text("revision")', '["editClassification"] = true',
    '["update"] = changes', "catch (InvalidOperationException ex)", "error.Message = ex.Message", "continue;",
    "await ReloadLive()", "修正を保存しました");
  assert.equal(editor.match(/await Host\.Send\(/g)?.length, 1);
  ordered(host, '"product" =>', "db::product_editor", 'result["revision"]', 'result["categories"]', '"productUpdate" =>',
    'flag("editClassification")', 'text("revision")?', "db::update_product_selection");
});
