import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const page = source("ActivityPages");
const actions = source("DownloadStatusActions");
const result = page.slice(page.indexOf("private static Row DownloadResult"), page.indexOf("private static FrameworkElement Browse"));

test("the live file inventory adds sibling actions without changing purchase or log navigation", () => {
  assert.match(source("Routes"), /Screen\.Downloads => ActivityPages\.Downloads\([\s\S]*?fileAction: client\.Host == null \? null : DownloadStatusAction/);
  assert.match(page, /Browse\(state, purchases \? Section\.Purchases : Section\.Logs, rows, openProduct, tools, logActions: logActions\)/);
  assert.match(page, /var query = downloads \? new LibrarySearch\(view\.Query\) : null/);
  assert.match(page, /if \(downloads\) search\.WatchFilter\(ApplyQuery\)/);
  assert.match(page, /ordered = Sorted\(matches\)[\s\S]*?ordered\.Skip\(offset\)\.Take\(PageSize\)[\s\S]*?DownloadResult\(row, query, fileAction, out shortcut, out files\)/);
  assert.match(page, /openProduct\(row\.Product!\.Id\)[\s\S]*?LibraryPages\.Band\(entry, shortcut, 410\)[\s\S]*?Track\(button, focusKey\)/);
});

test("inventory keeps scoped file actions and restores the same product across navigation and refresh", () => {
  assert.match(result, /files = InventoryFiles.Resolve\(item, entries, wholeProduct: false\)/);
  assert.match(result, /entry.Ambiguous \? ExplorerLabels.AmbiguousStatus\(item, entry\)/);
  assert.match(page, /if \(expanded\)[\s\S]*?view.Expanded.Add\(item.Id\)[\s\S]*?fileRows\(item, files\)/);
  assert.match(actions, /AddCardFiles\(list, item, inventory.Files, inventory.Folders, compact: true\)/);
  assert.match(source("Routes"), /Screen.Downloads \? libraryView.Downloads.Snapshot\(\)/);
  assert.match(source("Routes"), /libraryView.Downloads = inventory.Snapshot\(\)/);
  assert.match(page, /view.RestorePage\(ordered.Select\(r => r.Product!.Id\)/);
});

test("filename, edition and folder hits cannot fall back to all files for the product", () => {
  const basic = page.match(/var basic = [^;]+;/)?.[0] ?? "";
  assert.match(basic, /item\.Title.*item\.Shop.*item\.Status.*item\.TargetLabels/);
  assert.doesNotMatch(basic, /detail|Files|FolderNames|Variation/);
  assert.match(page, /item\.Files\.Concat\(item\.FileDetails\.Select\(f => f\.Name .* f\.EditionLabels\)\)\.Concat\(item\.FolderNames\)/);
  assert.match(result, /item\.FileDetails\.ToLookup\(f => f\.Name, f => f\.EditionLabels, StringComparer\.Ordinal\)/);
  assert.doesNotMatch(result, /fileAction\?\.Invoke\([^)]*EditionLabels/);
  assert.match(result, /query\.Terms\.All\(row\.Basic\.Contains\)[\s\S]*?fileAction\?\.Invoke\(item, \[\]\)/);
  assert.match(result, /ExplorerEntry\.From\(query\.MatchFiles\(item, row\.Basic, new\(item, includeProductVariations: false\)\)\)/);
  assert.match(result, /if \(entries\.Length == 0\) \{ shortcut = null; return row; \}\s*shortcut = fileAction\?\.Invoke\(item, entries\)/);
  assert.match(result, /entry\.Status == "未取得" \? "手元に未保存"[\s\S]*entry\.Name\)\.Append\(status\)[\s\S]*?entries\.Select\(Describe\)/);
});

test("single editions, ambiguous names and multi-hit menus reuse the explorer checks", () => {
  assert.match(actions, /if \(entries\.Length == 0\)\s*\{\s*if \(!CanOfferFileShortcut\(item\)\) return null;[\s\S]*?SoleProductEdition[\s\S]*?ScopedEditionButton\(item, entries, only,[\s\S]*?return FileShortcut\(item, compact: true, showRemote: true\)/);
  assert.match(actions, /if \(direct && \(remoteNames == null \|\| RemoteStillMissing\(item.Id\)\)\)\s*OpenScopedEdition\(button, item, entries, edition, remoteNames != null\);\s*else RunFileShortcut\(item, null, true\)/);
  assert.match(actions, /if \(!entry\.Folder && !entry\.Ambiguous\)\s*return FileShortcut\(item, entry\.Name, compact: true, showRemote: true\)/);
  assert.match(source("QuickFiles"), /"unity" when showRemote => "Unity（リモート）"/);
  assert.match(actions, /entry\.Folder \? "開く" : "版を確認"[\s\S]*?OpenMatchedEntry\(item, entry, false\)/);
  assert.match(actions, /menu\.Opening \+=[\s\S]*?menu\.Items\.Clear\(\);\s*AddMatchingEntries\(menu, item, entries\)/);
  assert.match(actions, /ExplorerEntry\.RemoteNames\(item, entries, UnityMenuName\)[\s\S]*?TrackRemoteItem\(choose, item\.Id,[\s\S]*?\}, names\)/);
  assert.doesNotMatch(actions, /UnityImport\(|FirstOrDefault\(|\.Selected|Host\.Send\(|\.Text\("path"\)/);
});

test("inventory labels, expanded rows and the Unity shortcut agree on the matched edition", () => {
  assert.match(result, /InventoryFiles.Resolve\(item, \[\], wholeProduct: true\)[\s\S]*?files.Summary\(\)/);
  assert.match(result, /entry\.Edition is \{ \} selected \? new\[\] \{ selected\.Variation \}/);
  assert.match(source("ActivityView"), /!wholeProduct && entries.Length == 0[\s\S]*?SelectedFile\.FromScope\(item, wholeProduct \? \[\] : entries\)/);
  assert.match(actions, /ExplorerEntry\.SoleLocalUnity\(item, entries, UnityMenuName, workspace.State.RemoteConfigured\)[\s\S]*?RunFileShortcut\(item, file.Name, true, source: FileMenuSource.Local, directMatch: file\)[\s\S]*?return direct;[\s\S]*?AddMatchingEntries\(menu, item, entries\)/);
});
