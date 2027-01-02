import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const row = read("AssetRow.cs");

test("the named local button survives a matching remote hint and the menu still opens the full picker", () => {
  const quick = read("QuickFiles.cs");
  assert.match(quick, /CanUseLocalAction\(AssetRow row\) => CanUseLocalAction\(row.Item.Id, row.RemoteFilter\)[^]*?RemoteUnresolved\(id\)[^]*?ReferenceEquals\(hintLibrary, workspace.State\)[^]*?hint.Status == "unity"[^]*?hint.UnityFiles\?\.Overlaps\(names\) == true/);
  assert.match(read("ProductFileMenu.cs"), /FileMenuChoices\(menu, unity, candidates[^]*?if \(\(IsExplorer \|\| searchRow != null \|\| avatarPage != null\) && saved.Length > 0 && saved.Length < candidates.Length\)[^]*?"リモートも含めてUnityで開く…"[^]*?if \(CurrentMenu\(\)\) RunFileShortcut\(item, null, true\)/);
});

test("matching file counts supplement the three persistent asset counts, including at narrow widths", () => {
  const footer = read("MainPage.xaml").split('x:Name="ExplorerFooter"')[1].split("</Border>")[0];
  assert.deepEqual(Array.from(footer.matchAll(/x:Name="(\w+)"/g), match => match[1]),
    ["Counts", "SelectedCounts", "SavedCounts", "MatchCounts"]);
  assert.match(footer, /<local:CommandStrip>/);
  assert.match(read("MainPage.xaml.cs"), /SavedCounts.Text = \$"保存済み \{rows.Count\(r => r.Item.Saved\)\}件";\s*MatchCounts.Text = matched == 0[^]*?MatchCounts.Visibility = If\(matched > 0\)/);
});

test("multiple saved editions keep a local picker while other Unity sources are pending, offline or available", () => {
  const quick = read("QuickFiles.cs");
  assert.match(row, /LocalOnlyChoices => LocalPreview.Choices/);
  assert.match(read("ExplorerLabels.cs"), /file == null \? SavedUnityChoices\(item, supported, remoteConfigured: false\) : null/);
  assert.match(quick, /row.LocalOnlyChoices is \{ \} options[^]*?!CurrentFileRow\(row\)[^]*?!CanUseLocalAction\(row\)[^]*?ExplorerShortcut.ForSavedPicker\(row.Item, UnityMenuName, options\)/);
  assert.match(quick, /scope\?\.CheckSavedPicker\(files\)[^]*?sources = scope.Local\(sources\)[^]*?scope\?\.SavedPicker == true && sources.Length == 0[^]*?throw new InvalidOperationException/);
  assert.match(quick, /bool showPicker = [^;]*scope\?\.SavedPicker == true/);
  assert.match(read("UnitySourcePicker.cs"), /if \(localOnly\) scope = "手元のファイルだけを表示しています。"/);
});

test("the local action keeps its named file when the share reports another Unity choice", () => {
  assert.match(row, /!live \|\| !remoteConfigured \|\| !LocalUnity \|\| SearchMatch != null \|\| Entries.Length != 0 \|\|\s*RemoteFilter.Length == 0\) return default;[^]*?localShortcut \?\?= ExplorerLabels.LocalShortcut.Read[^]*?localShortcut.Value.ForStatus\(remote\)/);
  assert.match(row, /LocalOnlyFile => LocalPreview.File/);
  assert.match(read("ExplorerLabels.cs"), /status is "" or "pending" or "offline" or "unity" \? this : default/);
  assert.match(row, /LocalOnlyFile != null \? "手元→Unity"/);
  assert.match(row, /手元の \{LocalLabel\(local\)\} をUnityで開く（リモートは確認しません）/);
  for (const key of ["MatchCaption", "ShowMatch", "TileSubtitle", "ListShortcutSize", "ListShortcutPadding"])
    assert.ok(row.slice(row.indexOf("internal void SetRemote")).includes("nameof(" + key + ")"));
  assert.match(read("MainPage.xaml"), /FontSize="\{x:Bind ListShortcutSize,Mode=OneWay\}" Padding="\{x:Bind ListShortcutPadding,Mode=OneWay\}" Click="OpenRowFiles"/);
});

test("local button rechecks the displayed file and never substitutes another source", () => {
  const quick = read("QuickFiles.cs");
  const branch = quick.slice(quick.indexOf("else if (row.LocalOnlyFile"), quick.indexOf("else if (row.Entries.Length == 0 && row.DirectMatch"));
  assert.match(branch, /!CurrentFileRow\(row\)[^]*?!CanUseLocalAction\(row\)[^]*?ExplorerEntry.OfflineLocalFile/);
  for (const key of ["Name", "Variation", "Bytes"]) assert.ok(branch.includes("fresh." + key + " != local." + key));
  assert.match(branch, /LiveMessage\([^]*?return;[^]*?RunFileShortcut\(row.Item, local.Name, true, source: FileMenuSource.Local, directMatch: local\)/);
  assert.doesNotMatch(branch, /RetryRemoteItem|FileActions|RunFileShortcut\(row.Item, null/);
});

test("only ordinary local product rows cache the Unity candidate preview", () => {
  assert.match(row, /!live \|\| !LocalUnity \|\| SearchMatch != null \|\| Entries.Length != 0 \|\| DirectMatch != null/);
  assert.match(row, /remote is "unity" or "pending" or "offline"\) return null/);
  assert.match(row, /if \(!choicesRead\)[^]*?ExplorerLabels.SavedUnityChoices\(Item, MainPage.UnityMenuName, remoteConfigured\);\s*choicesRead = true/);
  assert.match(row, /FileCaption => PendingLocalCheck != null \? "再確認" :\s*SavedChoices is \{ \} saved \? saved.Caption :/);
  assert.match(row, /FileHint => PendingLocalCheck is [^]*?SavedChoices is \{ \} saved \? saved.Hint/);
  assert.doesNotMatch(read("ExplorerLabels.cs"), /File\.Exists|Directory\.|Host\.Send|FileChoices\(/);
});

test("list and grid distinguish the saved picker, a single Unity command and a mixed file menu", () => {
  assert.match(row, /MatchedChoices is \{ \} matched \? matched.Caption :/);
  assert.match(row, /MatchedChoices is \{ \} matched \? matched.Hint :/);
  assert.match(row, /Entries.Length > 1 && DirectMatch == null \? "選択…"[^;]*?!CanUnity \? "ファイル" : "Unityで開く"/);
  assert.match(read("ExplorerLabels.cs"), /MatchedUnityChoices[^]*?ExplorerEntry.SavedRowChoices\(item, entries, supported\)[^]*?matches.Length > 1/);
  assert.match(read("QuickFiles.cs"), /ExplorerEntry.SavedRowChoices\(row.Item, row.Entries, UnityMenuName\) is \{ Length: > 1 \}/);
});

test("list and grid use the same hint for pointer and accessibility without changing the action", () => {
  const buttons = read("MainPage.xaml").match(/<Button [^>]*Click="OpenRowFiles"[^>]*>/g);
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    assert.match(button, /Content="\{x:Bind FileCaption,Mode=OneWay\}"/);
    assert.match(button, /ToolTipService.ToolTip="\{x:Bind FileHint,Mode=OneWay\}"/);
    assert.match(button, /AutomationProperties.Name="\{x:Bind FileHint,Mode=OneWay\}"/);
  }
  assert.doesNotMatch(read("QuickFiles.cs"), /SavedUnityChoices|\.SavedChoices\b/);
});
