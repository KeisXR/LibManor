import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/AvatarDetailPage.tsx");
const page = read("native/LibManor/AvatarPages.cs");
const cards = read("native/LibManor/AvatarDetailView.cs");
const context = read("native/LibManor/AvatarItemContext.cs");

test("The body file summary stays visible when collapsed, expanded rows use the checked file actions", () => {
  const body = cards.slice(cards.indexOf("AvatarFiles(AvatarItemContext context)"), cards.indexOf("AvatarSetStrip(Avatar avatar)"));
  assert.match(read("native/LibManor/Preferences.cs"), /AvatarFilesExpanded.*= true/);
  assert.match(body, /fileCount[\s\S]*?fileBytes[\s\S]*?meta\.Text[\s\S]*?if \(!expanded\) return;[\s\S]*?FileChoices\(id, config\)/);
  assert.match(body, /AddAvatarFileRows\(list, id, title, choices, config, size, Run\)/);
  assert.match(body, /prefs\.AvatarFilesExpanded = expanded = !expanded;[\s\S]*?SavePreferences/);
  assert.match(body, /files\.Unloaded.*revision\+\+/);
  assert.doesNotMatch(body, /File\.Open|Process\.Start|File\.Exists/);
});

test("avatar body files prioritize verified Unity actions before paging and fold only confirmed missing rows", () => {
  const rows = cards.split("private void AddAvatarFileRows(")[1].split("private FrameworkElement AvatarFiles(")[0];
  assert.match(react, /const present = item\.downloads\.filter[^]*?const foldMissing = missing\.length >= 4;[^]*?present\.map\(row\)[^]*?未ダウンロード/);
  assert.match(rows, /Missing\(JsonElement file\) => FileActionFilter.InScope\(file, FileActionScope.Missing\)/);
  assert.match(rows, /choices.Where\(file => !Missing\(file\)\)[^]*?OrderByDescending\(file => FileActionFilter.InScope\(file, FileActionScope.Unity\)\)[^]*?ThenByDescending\(file => FileActionFilter.InScope\(file, FileActionScope.Local\)\)[^]*?var missing = choices.Where\(Missing\)/);
  assert.match(rows, /LiveFileLine\(id, title, file, config, size, run, registerUnity: shortcuts.Add\)/);
  assert.match(rows, /more = AppendBatch\(rows, available, Row\);[^]*?pending.Length >= 4 && !searching[^]*?Fold\("未ダウンロード", pending, missingExpanded, value => missingExpanded = value\)[^]*?AppendBatch\(rows, pending, Row\)[^]*?fold.Expanding[^]*?body.Children.Count == 0\) AppendBatch\(body, group, Row\)/);
  assert.doesNotMatch(rows, /GroupBy|Distinct|UnityImport\(|Host.Send|FileChoices\(|Request\(/);
});

test("previous body files form a separate fold only when missing, with the label retained on search hits", () => {
  const rows = cards.split("private void AddAvatarFileRows(")[1].split("private FrameworkElement AvatarFiles(")[0];
  assert.match(react, /const superseded = item.downloads.filter\(\(file\) => file.state === "missing" && Boolean\(file.superseded\)\)[^]*?以前のファイル/);
  assert.match(rows, /choices.Where\(Missing\).ToLookup\(file => file.Flag\("superseded"\)\)/);
  assert.match(rows, /var pending = missing\[false\].Where\(Matches\)[^]*?var previous = missing\[true\].Where\(Matches\)[^]*?available.Length \+ pending.Length \+ previous.Length == 0/);
  assert.match(rows, /bool searching = search.Terms.Length > 0;[^]*?if \(previous.Length == 0\) return;\s*if \(searching\)[^]*?以前のファイル \{previous.Length\}件[^]*?AppendBatch\(rows, previous, Row\)[^]*?else Fold\("以前のファイル", previous, previousExpanded, value => previousExpanded = value\)/);
  assert.match(rows, /fold.Expanding[^]*?remember\(true\)[^]*?fold.Collapsed \+= \(_, _\) => remember\(false\)/);
});

test("the body search includes every edition before paging and routes arrow keys to visible actions only", () => {
  const rows = cards.split("private void AddAvatarFileRows(")[1].split("private FrameworkElement AvatarFiles(")[0];
  assert.match(rows, /FileActionFilter.Matches\(file, search, FileActionScope.All, ""\)[^]*?present.Where\(Matches\)[^]*?missing\[false\].Where\(Matches\)[^]*?missing\[true\].Where\(Matches\)[^]*?shortcuts.Clear\(\);\s*rows.Children.Clear\(\);\s*more = AppendBatch/);
  assert.match(rows, /if \(choices.Length >= 4\)[^]*?var input = query.WatchFilter\(\);\s*input.Changed \+= Draw;[^]*?BindFileKeys\(panel, query, input, shortcuts, \(\) => more\)/);
  assert.doesNotMatch(rows, /VirtualKey.Enter|\.Click|\.Focus\(|\.Send\(/);
});

test("an owned avatar's registered folders are browsable alongside or instead of downloadable files", () => {
  const body = cards.split("AvatarFiles(AvatarItemContext context)")[1].split("AvatarSetStrip(Avatar avatar)")[0];
  const reference = react.split('className="avatar-assets-body"')[1].split("{localOpener.dialog}")[0];
  assert.match(reference, /view\.localFiles\.map[^]*?file\.isDir \|\| isZipPath[^]*?rightPanel\.openFilesAt[^]*?!file\.isDir && isUnityOpenableName/);
  assert.match(body, /if \(!expanded\) return;[^]*?foreach \(var product in products\)[^]*?if \(choices\.Length > 0\)[^]*?AddAvatarFileRows\(list, id, title, choices,[^]*?\}\s*(?:\/\/[^\n]*\s*)*if \(product.Number\("fileCount"\) > 0\)/);
  const folders = body.split('if (product.Number("fileCount") > 0)')[1].split("var kind = await FileCheckKind")[0];
  assert.match(folders, /await Request\("productFolders", id\);\s*if \(!Current\(\) \|\| !expanded\) return;[^]*?f\.Text\("file"\)[^]*?Distinct\(StringComparer.Ordinal\)/);
  assert.match(folders, /new Asset \{ Id = id, Title = title, FolderNames = names \};\s*AppendBatch\(list, names, name => FileActionFolder\(owner, name, Run\)\)/);
  assert.match(folders, /catch \(InvalidOperationException error\)[^]*?!Current\(\) \|\| !expanded[^]*?Operation\("再読み込み", Read\)[^]*?continue;/);
  assert.match(folders, /else if \(choices.Length == 0\)[^]*?登録した保存先を確認できません[^]*?else if \(choices.Length == 0\)/);
  assert.doesNotMatch(folders, /UnityImport|LiveFileLine|FileShortcut|\.Text\("path"\)|list.Children.Clear|MissingFileActions/);
  const actions = read("native/LibManor/FileActionList.cs").split("private StackPanel FileActionFolder(")[1];
  assert.match(actions, /Add\("ファイルタブで見る", false\)[^]*?Add\("保存先を開く", true\)[^]*?ShowProductFile\(item, name, FileMenuSource.Folder, revealSelection: reveal\)/);
  assert.match(read("native/LibManor/ProductFileMenu.cs"), /await Request\("productFolders", item.Id\)[^]*?MatchingFiles\(folders, name, item.FolderNames\)[^]*?同名のフォルダを選択/);
});

test("The hero shares the React motion values and cancels pending local renders when leaving the page", () => {
  const hero = read("native/LibManor/AvatarHero.cs");
  const picture = read("native/LibManor/HeroPicture.cs");
  const original = read("src/components/AvatarHero.tsx");
  assert.ok(original.includes("progress * 0.35") && original.includes("progress * 18"));
  assert.ok(hero.includes("progress * .35") && hero.includes("progress * 18"));
  assert.match(hero, /Motion\.Enabled && !contrast/);
  assert.match(hero, /header\.Unloaded[\s\S]*?pending\?\.Cancel\(\)[\s\S]*?root\.Changed -=/);
  assert.match(picture, /!source\.IsFile \|\| source\.IsUnc[\s\S]*?Task\.Run[\s\S]*?token\.ThrowIfCancellationRequested/);
  assert.doesNotMatch(picture, /HttpClient|WriteAllBytes|DownloadFile/);
});

test("Avatar details keep the 2.x search and status controls, with separate local, remote and missing states", () => {
  for (const source of [react, page]) {
    assert.match(source, /対応アイテムを絞り込む[\s\S]+?対応アイテムの状態|対応アイテムの状態[\s\S]+?対応アイテムを絞り込む/);
    assert.match(source, /すべて[\s\S]*?ローカル[\s\S]*?リモート[\s\S]*?未ダウンロード[\s\S]*?に未導入/);
    assert.ok(source.includes("条件を外す"));
  }
  assert.match(context, /1 => item\.Saved/);
  assert.match(context, /2 => !item\.Saved && Hint\(item\.Id\) is "remote" or "unity"/);
  assert.match(context, /3 => !item\.Saved && item\.Missing && item\.Files\.Length > 0 &&\s*\(!state\.RemoteConfigured \|\| Hint\(item\.Id\) == "missing"\)/);
  assert.match(page, /controls\.Items\.Matches\(a, pos\.Status\)[\s\S]*?terms\.All/);
  assert.match(page, /AdditionalItems\("汎用", generic\)[\s\S]*?AdditionalItems\("対応版未設定", unset/);
});

test("Returning to an avatar restores open sections and each group's visible batches before scrolling", () => {
  const library = read("native/LibManor/LibraryPages.cs");
  assert.match(page, /ui\.Details\.TryGetValue\(avatar\.Id, out var pos\)/);
  assert.match(page, /pos\.ExpandedSections\.Contains\(key\)[\s\S]*?section\.Content = content\(\);\s*section\.IsExpanded = true/);
  assert.match(page, /section\.Expanding[\s\S]*?pos\.ExpandedSections\.Add\(key\)[\s\S]*?section\.Collapsed[\s\S]*?pos\.ExpandedSections\.Remove\(key\)/);
  assert.match(page, /DetailSection\("アバターの情報"/);
  assert.match(page, /AppendProducts\(rows, products, \(true, title\)\)/);
  assert.match(page, /AppendProducts\(output, group\.ToArray\(\), \(false, group\.Key\)\)/);
  assert.match(page, /Math\.Min\(data\.Length, limit\)[\s\S]*?more\.Click[\s\S]*?pos\.ItemLimits\[key\] = shown \+ batch[\s\S]*?Append\(pos\.ItemLimits\.GetValueOrDefault\(key, batch\)\)/);
  assert.match(page, /void ResetItemFilter\(\)[\s\S]*?pos\.Reset\(\);\s*pos\.OtherOffset = null;\s*pos\.Top = page\.VerticalOffset/);
  assert.match(library, /void Reset\(\)[\s\S]*?ItemLimits\.Clear\(\)/);
  assert.doesNotMatch(library, /ExpandedSections\.Clear\(/);
});

test("One linked project supplies the marks in place, only fresh explicit negative verdicts can be filtered", () => {
  assert.match(context, /p\.AvatarIds\.Contains\(avatar\.Id\)/);
  assert.match(context, /page\.avatarMarkProjects\[avatar\.Id\] = project\.Id/);
  assert.equal(context.match(/"projectContents"/g)?.length, 1);
  assert.doesNotMatch(context, /"projectScan"|ReloadLive\(|Navigate\(/);
  assert.match(context, /request == revision && Current && row\.IsLoaded/);
  assert.match(context, /ProjectScan\.Read\(data\)[\s\S]*?!scan\.Current \|\| data\.Flag\("deferred"\)[\s\S]*?return;[\s\S]*?data\.Rows\("products"\)/);
  assert.match(context, /"installed" => "導入済み", "partial" => "一部導入済み"/);
  assert.match(context, /if \(Active\(\)\)[\s\S]*?updateFilter\(project.Id, complete \? project.Name : null, false\)/);
  assert.match(page, /if \(pendingFilter != id\) pendingFilter = null[\s\S]*?if \(project != null\)[\s\S]*?if \(pendingFilter == id\) status.SelectedIndex = 4/);
  assert.match(context, /4 => complete && verdicts\.GetValueOrDefault\(item\.Id\) == "missing"/);
  assert.match(page, /if \(status\.SelectedIndex == 4\) status\.SelectedIndex = 0;/);
});

test("Remote filters batch hidden rows, cancel on navigation and use the same per-edition hints as visible shortcuts", () => {
  const remote = read("native/LibManor/RemoteItems.cs");
  assert.match(page, /if \(pos\.Status is not \(2 or 3\)\) return;/);
  assert.match(page, /items\.Unloaded[\s\S]*?StopChecking\(\)[\s\S]*?items\.Collapsed[\s\S]*?StopChecking\(\)/);
  assert.match(context, /request == filterRequest && Current && owner\.IsExpanded && owner\.IsLoaded/);
  assert.match(context, /pending\.Take\(16\)[\s\S]*?await page\.ReadRemoteBatch\(host, missing, includeFiles: true\)/);
  assert.match(context, /Hint\(id\) is null or "offline"/);
  assert.match(remote, /InView\(p\.Key\)[\s\S]*?Take\(16\)[\s\S]*?await ReadRemoteBatch\(host, ids, includeFiles\)/);
  assert.match(remote, /generation != remoteGeneration[\s\S]*?return;[\s\S]*?remoteHints\[id\] =/);
  assert.doesNotMatch(context, /"remoteHints"|"pull"|File\.Exists/);
});

test("Avatar cards toggle only the edited section and keep the ordinary chooser outside editing", () => {
  const original = read("src/components/AssetSetActions.tsx");
  const action = cards.slice(cards.indexOf("private FrameworkElement AvatarSetAction("), cards.indexOf("private FrameworkElement AvatarItem("));
  assert.match(react, /<ProductSetQuickAction item=\{item\}/);
  assert.match(original, /aria-pressed=\{included\}[\s\S]*?controller\.toggle\(item, editing\)/);
  assert.match(action, /if \(editingSetId == null\)[\s\S]*?await QuickAddProduct\(item\)/);
  assert.match(action, /!s\.ReadOnly && s\.Id == editingSetId[\s\S]*?folderId != null && folder == null/);
  assert.match(action, /included = target\.IdsIn\(folderId\)\.Contains\(item\.Id\)[\s\S]*?toggle\.IsChecked = included/);
  assert.match(action, /toggle\.Loaded .*AvatarQuickActionsChanged \+= Update[\s\S]*?toggle\.Unloaded .*AvatarQuickActionsChanged -= Update/);
  assert.match(read("native/LibManor/ExplorerCommands.cs"), /void SyncQuickActions\(\)\s*\{\s*SyncAvatarQuickActions\(\);/);
  assert.match(action, /toggle\.Click[\s\S]*?!ReferenceEquals\(state, workspace\.State\)[\s\S]*?target\.Id != editingSetId \|\| folderId != editingFolderId\) return/);
  assert.match(action, /if \(included\) await RemoveSetEntries\(target, \[item\.Id\], folderId, quick: true\);\s*else await AddProductsToSet\(target, folderId, \[item\]\)/);
  assert.match(cards, /actions\.Children\.Add\(AvatarSetAction\(item\)\);\s*actions\.Children\.Add\(BoothButton\(item\)\)/);
});

test("The avatar card keeps direct Unity actions for both a named edition and the product chooser", () => {
  const quick = read("native/LibManor/QuickFiles.cs");
  const files = read("native/LibManor/WorldFiles.cs");
  assert.match(cards, /ProductMenu\(item, Preview, showLocation: true, fileMatch: fileMatch\)/);
  assert.match(read("native/LibManor/ProductMenu.cs"), /AddProductFileActions\(menu, item\)/);
  assert.match(read("native/LibManor/ProductFileMenu.cs"), /RunFileShortcut\(item, name, true, source: source\)/);
  assert.match(cards, /bool shortcut = fileMatch == null && [^\n]*item\.Files\.Length != 1 && item\.FileDetails\.Length > 0;[\s\S]*?FileShortcut\(item\)/);
  assert.match(cards, /BindProductDrag\(preview, item\)[\s\S]*?item\.FolderNames\.Length > 0\)[\s\S]*?AvatarFiles\(item, fileMatch\)/);
  assert.match(cards, /購入した対応版を設定…[\s\S]*?EditProduct\(item\)/);
  const body = quick.slice(quick.indexOf("private FrameworkElement AvatarFiles("));
  assert.match(body, /CardFiles\(item, match, compact: true\)/);
  assert.match(body, /body\.SizeChanged[\s\S]*?e\.NewSize\.Width >= 600 \? 80 : 0;[\s\S]*?body\.Padding/);
  assert.doesNotMatch(body, /Take\(3\)|PanelFilesButton|new ScrollViewer|Host\.Send|Request\(/);
  assert.match(files, /if \(!folder && UnityMenuName\(name\)\) actions\.Children\.Add\(FileShortcut\(item, name\)\)/);
  assert.match(files, /ShowProductFile\(item, name, source, revealSelection: true\)[\s\S]*?ShowProductFile\(item, name, source\)/);
});

test("avatar row, menu and archive keep the chosen edition in the preview and the file tab", () => {
  const panel = read("native/LibManor/Inspector.cs");
  assert.match(cards, /void Preview\(\) => ShowAvatarProduct\(item, fileMatch\);\s*preview.Click[\s\S]*?BindPreviewSelection\(preview,[\s\S]*?choice.Avatar.Matches\(fileMatch\)/);
  assert.match(cards, /more.Flyout = ProductMenu\(item, Preview,[\s\S]*?preview.ContextFlyout = ProductMenu\(item, Preview,/);
  assert.match(panel, /Screen.Avatar when panelProduct\?\.Source == route => panelProduct.Avatar\?\.Resolve\(item\)/);
  assert.match(panel, /Avatar = LibrarySearch.AvatarScope.Capture\(match\)[\s\S]*?panelFile = null;\s*OpenPanel\(tab\)/);
  assert.match(panel, /panelProduct\?\.Avatar is \{ CatalogOnly: true \}[\s\S]*?商品の全ファイルを見る[\s\S]*?else if \(scoped/);
  assert.match(read("native/LibManor/PanelFiles.cs"), /LibrarySearch.AvatarScope.Archive\(card, file.Text\("file"\), file.Text\("variation"\)\)[\s\S]*?Avatar = scope/);
});

test("the avatar file mark jumps to its own matching rows and never opens a different edition", () => {
  assert.match(react, /<FileMark[\s\S]*?scrollIntoView\(\{ block: "nearest" \}\)/);
  const mark = cards.slice(cards.indexOf("private Button AvatarFileMark("), cards.indexOf("private FrameworkElement AvatarItem("));
  assert.match(mark, /ExplorerEntry\.From\(match\)[\s\S]*?AmbiguousStatus\(item, shared\)[\s\S]*?\[var single\] => single\.Status/);
  assert.match(mark, /FileLink\(status, \(\) => files\.StartBringIntoView\(/);
  assert.match(mark, /entries is \[\{ Probe: true \}\][\s\S]*?TrackRemoteItem\(mark, item\.Id,[\s\S]*?"remote" when entries\.Length == 0[\s\S]*?entries is \[var file\] \? \[file\.Name\] : null/);
  assert.doesNotMatch(mark, /ShowPanelProduct|ShowAvatarProduct|RunFileShortcut|OpenEdition|UnityImport|FileActions/);
  assert.match(cards, /if \(catalogOnly\)[\s\S]*?商品の全ファイルを見る[\s\S]*?ShowAvatarProduct\(item, null, Panel\.Files\)[\s\S]*?else if[\s\S]*?var files = AvatarFiles\(item, fileMatch\);\s*card\.Children\.Add\(files\);[\s\S]*?actions\.Children\.Insert\(0, AvatarFileMark\(item, fileMatch, files\)\)/);
});

test("Avatar filters bring matching edition and folder names forward without a shortcut to an unrelated file", () => {
  assert.match(page, /a\.Files\.Concat\(a\.FolderNames\)\.Concat\(a\.FileDetails\.Select\(f => f\.EditionLabels\)\)/);
  const files = read("native/LibManor/WorldFiles.cs");
  assert.match(files, /bool shared = file\?\.SharedName == true \|\|[\s\S]*?DuplicateFileNames\(item\)\.Contains\(name\)/);
  assert.match(files, /else if \(shared\)\s*Add\("版を確認", \(\) => RunFileShortcut\(item, name, false\)\);\s*else if \(file is \{ IsEdition: true \} edition\)[\s\S]*?else if \(folder \|\| saved \|\| remote\)/);
  assert.match(page, /controls\.Items\.FileSearch = terms\.Length > 0 \? new LibrarySearch\(pos\.Query\) : null/);
  assert.match(context, /MatchAvatarFiles\(Asset item\)[\s\S]*?if \(search\.Terms\.All\(text\.Contains\)\) return null[\s\S]*?search\.MatchFiles\(item, text, new\(item, includeProductVariations: false\)\)/);
  assert.match(cards, /var fileMatch = independent \? null : context\.MatchAvatarFiles\(item\);[\s\S]*?fileMatch == null[\s\S]*?AvatarFiles\(item, fileMatch\)/);
  assert.doesNotMatch(context, /"files"|"packages"|"launch"/);
});

test("other outfits share Rust's ordered candidates and have their own search, batches and product commands", () => {
  const host = read("src-tauri/src/uno_host.rs");
  const other = read("native/LibManor/OtherOutfits.cs");
  assert.match(host, /\.unsupported_outfits\s*\.iter\(\)\s*\.map\(\|item\| item.booth_id.as_str\(\)\)[\s\S]*?"otherOutfitIds":other_outfit_ids/);
  assert.match(context, /await Details\(\)\).Rows\("otherOutfitIds"\)[\s\S]*?ids.Select/);
  assert.match(cards, /await context.Details\(\)\).Rows\("products"\)/);
  assert.match(page, /OtherOutfitSection[\s\S]*?if \(total == 0 && unset.Length == 0\) return page/);
  for (const label of ["ほかの衣装を検索", "商品名・ショップ名・商品IDで検索", "該当する衣装はありません。", "さらに表示"])
    assert.ok(react.includes(label) && other.includes(label), label);
  assert.match(other, /const int batch = 30[\s\S]*?a.Title[\s\S]*?a.Shop[\s\S]*?a.Id[\s\S]*?context.OtherCard[\s\S]*?pos.OtherLimit = batch/);
  assert.match(other, /section.Loaded[\s\S]*?page.UpdateLayout\(\)[\s\S]*?page.VerticalOffset \+ SectionTop\(\) \+ offset[\s\S]*?page.ChangeView/);
  assert.match(other, /page.PointerWheelChanged \+= .*restore = null/);
  assert.doesNotMatch(other, /\.Eligible|\.BodyId|\.Genre|\.FileSearch|pos\.Query/);
});

test("avatar cards load more on scroll and distinguish an unlinked catalog variation", () => {
  assert.match(page, /page.ViewportHeight \* 1.6[\s\S]*?Append\(pos.ItemLimits\[key\]\)/);
  assert.match(page, /more.Loaded[\s\S]*?page.ViewChanged \+= Scrolled[\s\S]*?more.Unloaded[\s\S]*?page.ViewChanged -= Scrolled/);
  assert.match(page, /Concat\(a.Variations.Select\(v => v.Name\)\)/);
  assert.match(cards, /if \(catalogOnly\)[\s\S]*?該当する配布ファイルは特定できません[\s\S]*?else if[\s\S]*?AvatarFiles\(item, fileMatch\)/);
  for (const label of ["非公開", "無料", "R-18", "未購入"]) assert.ok(cards.includes(label));
});
