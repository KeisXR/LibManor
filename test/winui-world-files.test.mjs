// Card layout and command wiring. Host integration tests own file resolution and inspection.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const world = read("native/LibManor/WorldFiles.cs");
const row = world.slice(world.indexOf("private FrameworkElement WorldFileLine("));
const quick = read("native/LibManor/QuickFiles.cs");
const live = read("native/LibManor/LiveFiles.cs");
const react = read("src/pages/AvatarDetailPage.tsx");

function ordered(text, ...parts) {
  let start = 0;
  for (const part of parts) {
    const index = text.indexOf(part, start);
    assert.notEqual(index, -1, part);
    start = index + part.length;
  }
}

test("saved filenames use the inspected association for packages and retain a separate Unity action", () => {
  const open = quick.split("private Button CardFileName")[1].split("\n    }")[0];
  assert.match(world, /projectActions == null && client\.Host != null && !shared && !remote &&\s*file is \{ Status: "保存済み" \} && status == "保存済み" \? CardFileName/);
  ordered(open, 'EndsWith(".unitypackage"', "link.IsLoaded && owner == client && state == workspace.State",
    "if (busy || !Current()) return", "await FileChoices(item.Id, default)", "if (!Current()) return",
    "ExplorerEntry.ResolveCardFile", "if (package)", "await UnityImport", "association: true", "else", '["op"] = "local"');
  assert.doesNotMatch(open, /Process\.|Launcher\.|OpenProductFiles|RunFileShortcut/);
});

test("world cards present recorded files and folders first and fold four missing rows like ItemCard", () => {
  ordered(react, "function DownloadFiles(", "foldMissing = missing.length >= 4",
    "ファイル名を取得できていません", "present.map(row)", "未ダウンロード", "missing.map(row)");
  ordered(world, "CardFiles(Asset item, LibrarySearch.Product? match, bool compact = false)", "var files = FilesOf(item)", "f.Name.Length is >= 4 and <= 12",
    "f.Name.All(char.IsAsciiDigit)", "ファイル名を取得できていません",
    'files.Where(f => f.Status != "未取得")', "WorldFileRows(present", "file.Name, file.Status, file)",
    "WorldFileRows(folders", '"登録フォルダ", file: null', 'files.Where(f => f.Status == "未取得")',
    "WorldMissingFiles(item, missing, compact)", "AppendBatch(rows, files, draw)");
  ordered(world, '=> "未ダウンロード"', "if (current.Length < 4) Append(rows, current)",
    "else Fold(label, current, missingExpanded", "new Expander", "IsExpanded = expanded",
    "fold.Expanding", "if (body.Children.Count == 0) Append(body, group)");
});

test("avatar files show a dozen rows directly, rendering overflow once and preserving each file's action", () => {
  ordered(world, "AddCardFiles(list, item, files, folders, compact)", 'compact ? "ほかのファイル" : null',
    'compact ? "ほかの登録フォルダー" : null', "WorldMissingFiles(item, missing, compact)",
    "const int visible = 12", "if (overflow == null || files.Length <= visible)", "AppendBatch(rows, files, draw)",
    "files.Take(visible)", "rows.Children.Add(draw(file))", "new Expander", "files.Length - visible",
    "more.Expanding", "if (more.Content != null) return", "AppendBatch(rest, files[visible..], draw)", "more.Content = rest",
    'compact ? "ほかのリモートファイル" : null');
  assert.doesNotMatch(world, /new ScrollViewer|files\.Take\(3\)|files\.Skip\(3\)/);
});

test("only missing older editions fold, independently of the four-file threshold and remote availability", () => {
  ordered(react, 'file.state !== "missing"', 'file.state === "missing" && !file.superseded',
    'file.state === "missing" && Boolean(file.superseded)', "foldMissing = missing.length >= 4",
    "superseded.length > 0", "以前のファイル");
  ordered(world, 'files.Where(f => f.Status != "未取得")', 'files.Where(f => f.Status == "未取得")',
    "bool missingExpanded = false, previousExpanded = false", "missing.Where(f => remote.Contains(f.Name))",
    'WorldFileLine(item, file.Name, "リモート", file, remote: true)', "rest = missing.Where(f => remote?.Contains(f.Name) != true)",
    "current = rest.Where(f => !f.Superseded)", "superseded = rest.Where(f => f.Superseded)",
    "current.Length < 4", "value => missingExpanded = value", "if (superseded.Length > 0)",
    'Fold("以前のファイル", superseded, previousExpanded, value => previousExpanded = value)',
    "remember(true)", "remember(false)");
  ordered(row, "else if (folder || saved || remote)", "FileShortcut(item, name)",
    'status == "未ダウンロード" && file?.Superseded == false ? "ダウンロード…" : "配布ファイルを確認"',
    "RunFileShortcut(item, name, false)");
});

test("file-specific variation and new marks follow the filename without changing the lookup name", () => {
  ordered(react.slice(react.indexOf("function DownloadRow(")), "download-name", "file.isNew",
    "新しいファイル", "file.variation ?", "placeLabelForFile", "file.sizeBytes != null");
  ordered(row, "bool folder = file == null", "InspectionDisplay.Label(name)",
    'InspectionDisplay.Label(file?.EditionLabels ?? "")', 'file?.SharedName == true', "file?.Bytes", "Text = label",
    "file?.IsNew == true", "新しいファイル", 'SettingsBrush("GoodBrush")', "if (variation.Length > 0)",
    'Text = "　" + variation', "status + (bytes is > 0", "FileShortcut(item, name)");
  assert.doesNotMatch(row, /item\.(?:Variations|Updated)|(?:FileShortcut|ShowProductFile)\(item, (?:label|variation)/);
  ordered(world, "RepeatedNames.GetValue(item.FileDetails", "StringComparer.OrdinalIgnoreCase");
  ordered(row, "bool shared = file?.SharedName == true", "DuplicateFileNames(item).Contains(name)",
    "else if (shared)", 'Add("版を確認", () => RunFileShortcut(item, name, false))',
    "else if (folder || saved || remote)");
});

test("wrapping filenames keep status and size with compact, accessible actions", () => {
  ordered(row, 'status is "保存済み" or "一部あり"', "InspectionDisplay.Label(name)", "FontSize = 13",
    "TextWrapping = TextWrapping.Wrap", "Text = label", "status + (bytes is > 0", "FormatSize(bytes.Value)",
    "new CommandStrip", "HorizontalAlignment.Right", "button.FontSize = 12",
    "AutomationProperties.SetName(button, label", "SavedCardActions(item, file, link, availability, actions) : actions",
    "LibraryPages.Band(filename, commands");
  assert.doesNotMatch(row, /TextTrimming\.CharacterEllipsis|MaxLines/);
});

test("local and folder rows use exact names, preserve React command order and never send a folder to Unity", () => {
  ordered(react.slice(react.indexOf("function DownloadRow(")), "保存先を開く", "ファイルタブで見る",
    "isUnityOpenableName", "UnityOpenButton");
  ordered(row, "if (client.Host == null)", "if (!folder) Add(inspect, () => ShowPanelProduct(item, Panel.Files, name))",
    "else if (folder || saved || remote)", "folder ? FileMenuSource.Folder : remote ? FileMenuSource.Remote : FileMenuSource.Local",
    "if (!remote)", "Add(reveal", "ShowProductFile(item, name, source, revealSelection: true)",
    "if (folder || FilePlace.IsArchive(name))", "Add(inspect", "ShowProductFile(item, name, source)",
    "if (!folder && UnityMenuName(name))", "FileShortcut(item, name)");
  ordered(quick, "var listing = await FileChoices(id, default, previewEntries)", "ProjectTransfer.MatchingFiles(listing, name", "ProjectTransfer.Sources(files)",
    "sources.Length > 1", "await PickUnityFile", 'await UnityImport(id, selected.Text("path"), selected.Text("stamp")');
  assert.doesNotMatch(world, /\bUnityImport\(|\b(?:Directory|File|Launcher|Process)\.|workspace\.Selected/);
});

test("remote-only rows require name-level hints in the visible batch, with a retry on disconnect", () => {
  ordered(world, "!f.IsEdition && !f.SharedName && !repeated.Contains(f.Name)", "if (workspace.State != state) return", 'status == "unity" && hintLibrary == state && !remoteUnavailable',
    "remoteHints.TryGetValue(item.Id", "hint.Until > Environment.TickCount64", "hint.UnityFiles",
    "remote.Intersect(probeNames, StringComparer.Ordinal)", 'status == "offline"', "もう一度確認", "RetryRemoteItem(item.Id)", 'status == "remote"',
    "リモートにファイルがあります", "missing.Where(f => remote.Contains(f.Name))", "remote: true",
    "missing.Where(f => remote?.Contains(f.Name) != true)", 'or "remote" => "未確認"',
    "client.Host != null && state.RemoteConfigured && probeNames.Length > 0", "if (probe) TrackRemoteItem(rows, item.Id, Render, probeNames)");
  ordered(read("native/LibManor/RemoteItems.cs"), "remoteViews.Where(p => InView(p.Key))", ".Distinct()", ".Take(16)",
    "await ReadRemoteBatch(host, ids, includeFiles)");
  assert.doesNotMatch(world, /\.Send\(|\bRequest\(|FileChoices\(|ReadRemoteBatch\(/);
  assert.doesNotMatch(world.split("private FrameworkElement SavedCardActions")[0], /\.Loaded \+=/);
});

test("saved cards use only the local observation when loaded and restore their original commands together", () => {
  const saved = world.split("private FrameworkElement SavedCardActions")[1];
  ordered(saved, "checks.ForFile(id, file)", "RecheckCard(item, edition)", "actions.Visibility = If(!missing)",
    "retry.Visibility = If(missing)", 'availability.Text = missing ? "　要再確認" : label',
    "AutomationProperties.SetName(link, missing ? action : name)", "panel.Loaded +=", "checks.Changed += Update",
    "Update(item.Id)", "panel.Unloaded +=", "checks.Changed -= Update");
  assert.doesNotMatch(saved.slice(saved.indexOf("panel.Loaded +=")), /LiveWork|RecheckCard|RetryRemoteItem|TrackRemoteItem/);
  ordered(quick, "CurrentFileChecks.ForFile(item.Id, expected)", "RecheckCard(item, missing)", "return;", "await FileChoices(item.Id");
});

test("incomplete records, remote copies and downloads go through the existing single-file review", () => {
  ordered(world, "live && item.Saved && item.FileDetails.Length == 0", "FileShortcut(item)",
    "files.Length == 0 && item.FolderNames.Length == 0", "ファイル情報がまだありません", "配布ファイルを確認", "インポートを開く");
  ordered(row, "版を確認", "RunFileShortcut(item, name, false)", "ローカルへコピー…", "RunFileShortcut(item, name, false)",
    "ダウンロード…", "RunFileShortcut(item, name, false)");
  ordered(quick, "if (!unity || sources.Length == 0)", "await FileActions(id, title, files");
  ordered(live, "private async Task FileActions(", "var exact = resolved.Select", "LiveFileLine(id, title, file",
    "ローカルへコピー", "DownloadSelectedFile(id, title, file, config)", "if (!await ConfirmLive(");
  assert.doesNotMatch(world, /DownloadSelectedFile\(|\bCopyFile\(|LookupFiles\(/);
});

test("empty live cards offer the eligible file lookup inline without fetching anything on display", () => {
  const checks = read("native/LibManor/WorldFileChecks.cs");
  ordered(react, "function ItemCard(", "const checkKind = fileCheckKind(item)", "!hideFiles && checkKind",
    "void checkFiles(checkKind)", "fileCheckLabel(checkKind, checkingFiles)");
  ordered(world, "files.Length == 0 && item.FolderNames.Length == 0", "!item.Saved && client.Host is { } host",
    "EmptyCardFiles(item, host, Details)", "return list", "保存記録があります。");
  ordered(checks, 'kind == "offline"', 'FileLink("接続を確認"', '"import-pairing-code"', 'FileLink("インポートを開く"',
    'kind is "present" or "unknown"', 'FileLink("配布ファイルを確認", details)',
    "MissingFileActions(body, item.Id, item.Title, kind, config", "if (Current()) LiveWork(label, run)");
  ordered(live, "private void MissingFileActions(", 'kind == "free"', "Add(FindFreeFiles, () => LookupFiles(",
    'kind == "purchased" && config.GetProperty("integration").Flag("extensionBridgeConnected")',
    "Add(ReadPurchasedFiles, () => LookupFiles(", 'kind == "unverified"', 'Link("購入履歴を開く"',
    'kind == "unpublished"');
  assert.doesNotMatch(checks, /LookupFiles\(|fetchFiles|DownloadSelectedFile\(|enableExtension|FileChoices\(/);
});

test("local file checks follow visible cards and discard stale host, connection or library replies", () => {
  const checks = read("native/LibManor/WorldFileChecks.cs");
  ordered(checks, "body.IsLoaded && client.Host == host && workspace.State == library",
    "if (shown == key) return", "body.Children.Clear()", "checkedCard || !Current() || !InView(body)",
    "int ticket = ++revision", "ticket == revision && Current()", 'if (!host.Listening) { Render("offline"); return; }',
    'Request("fileCheck", item.Id)', 'if (!Active()) return', 'kind == "purchased" ? await ReadBridgeStatus(Active)',
    'if (!Active()) return', 'Render(host.Listening ? kind : "offline", config)', 'catch (Exception)',
    'if (Active()) Render(host.Listening ? "unknown" : "offline")');
  ordered(checks, "void Reset()", "++revision", "checkedCard = false", "void ConnectionChanged() => queue.TryEnqueue",
    "if (!Current()) return", "Reset()", "Check()", "body.Loaded +=", "host.ConnectionChanged += ConnectionChanged",
    "body.Unloaded +=", "host.ConnectionChanged -= ConnectionChanged", "Reset()", "body.EffectiveViewportChanged +=");
  ordered(read("src-tauri/src/uno_host.rs"), '"fileCheck" => json!({"kind":db::native_file_check',
    '"fetchFiles" =>', '!flag("confirmed")', "db::native_file_check", 'req["kind"] != kind');
});
