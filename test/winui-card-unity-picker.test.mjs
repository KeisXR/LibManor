import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const cards = read("ProductCards");
const actions = read("DownloadStatusActions");
const picker = actions.slice(actions.indexOf("private Button SavedPickerButton("), actions.indexOf("private Button? DownloadStatusAction("));

test("world cards expose a local Unity picker above long file lists without replacing individual file actions", () => {
  assert.match(cards, /SearchSavedShortcut\(match\)[^]*?else if \(WorldCards && row.SearchMatch == null && row.Entries.Length == 0 && client.Host != null\)/);
  assert.match(cards, /ExplorerLabels.LocalShortcut.Read\(item, UnityMenuName\)[^]*?else if \(saved.Choices is \{ \} choices\)[^]*?badges.Children.Add\(SavedPickerButton\(item, [^]*?choices.Count:N0[^]*?choices.Hint,[^]*?ExplorerShortcut.ForSavedPicker\(item, UnityMenuName, choices\), CurrentWorldCard\)/);
  assert.match(read("ExplorerLabels"), /file == null \? SavedUnityChoices\(item, supported, remoteConfigured: false\) : null/);
  assert.match(cards, /WorldCards && ReferenceEquals\(body.Tag, row\) && CurrentFileRow\(row\)[^]*?content.Children.Add\(CardFiles\(item, row.SearchMatch\)\)/);
  assert.match(read("WorldFiles"), /if \(!folder && UnityMenuName\(name\)\) actions.Children.Add\(FileShortcut\(item, name\)\)/);
  assert.match(read("ExplorerLabels"), /if \(count < 2 \|\| item.Files.Any/);
});

test("world cards put a sole named saved edition before its missing siblings and leave single-file cards alone", () => {
  const react = path => readFileSync(new URL("../src/" + path + ".tsx", import.meta.url), "utf8");
  assert.match(react("pages/WorldsPage"), /<GenreBrowser title="ワールド"/);
  assert.match(react("components/GenreBrowser"), /<ItemCard[^]*?item=\{probed.get\(item.boothId\) \?\? item\}/);
  assert.match(react("pages/AvatarDetailPage"), /const unityPath = savedPath \?\? remoteOpenPath[^]*?target=\{\{ path: unityPath, boothId: item.boothId \}\}/);
  assert.match(cards, /bool CurrentWorldCard\(\) => WorldCards && ReferenceEquals\(body.Tag, row\) && CurrentFileRow\(row\);[^]*?if \(saved.File != null\)\s*badges.Children.Add\(LocalCardShortcut\(item, saved, _ => CurrentWorldCard\(\)\)\);[^]*?else if \(saved.Choices/);
  const single = read("ExplorerFiles").split("internal static AssetFile? OfflineLocalFile(")[1].split("\n    }")[0];
  assert.match(single, /item.Files.Length < 2[^]*?!names.TryAdd[^]*?if \(names.Count < 2\) return null[^]*?file.SharedVariations.Length != 0[^]*?file.SharedEditions.Length != 0/);
  assert.match(single, /if \(file.Status == "未取得"\) continue;[^]*?file.Status != "保存済み" \|\| saved != null \|\| file.Bytes is not > 0[^]*?saved == null \|\| names.Count != 0/);
});

test("a world card's local action rechecks its container and edition without requiring a remote probe", () => {
  const quick = read("QuickFiles");
  const button = quick.split("private Button LocalCardShortcut(")[1].split("private void OpenRowFiles(")[0];
  assert.match(quick, /MixedSavedShortcut\([^]*?return LocalCardShortcut\(item, shortcut, current, names, general\)/);
  assert.match(button, /string\[\]\? names = null[^]*?bool localOnly = true[^]*?手元→Unity[^]*?if \(names != null\)\s*TrackRemoteItem/);
  assert.match(button, /!button.IsLoaded[^]*?checks != CurrentFileChecks[^]*?!current\(button\)[^]*?names != null && !CanUseLocalAction\(item.Id, names\)[^]*?fresh.Name != local.Name \|\| fresh.Variation != local.Variation \|\| fresh.Bytes != local.Bytes/);
  assert.match(button, /RecheckCard\(item, missing\)[^]*?RunFileShortcut\(item, local.Name, true, source: FileMenuSource.Local, directMatch: local\)/);
  assert.match(quick, /scope\?\.NeedsLocalReview\(files\)[^]*?scope\?\.CheckDirectMatch\(files\)[^]*?ProjectTransfer.Sources\(files\)/);
  assert.doesNotMatch(button, /workspace.Selected|UnityImport\(|Host.Send|ShowPanelProduct/);
});

test("search, avatar and inventory card actions use only the matched saved files and preserve mixed menus", () => {
  assert.match(read("SearchPage"), /if \(match.MatchedFiles.Length > 0\) return AvatarSavedMatches\(item, match\)/);
  assert.match(read("AvatarDetailView"), /if \(local.Length == 0\) return null;\s*var button = DownloadStatusAction\(item, local\)/);
  assert.match(actions, /if \(ExplorerEntry.SavedRowChoices\(item, entries, UnityMenuName\) is \{ Length: > 1 \} matches\)\s*{\s*var preview = ExplorerLabels.MatchedUnityChoices\(item, matches\);\s*return SavedPickerButton\(item, preview.Caption, preview.Hint,[^]*?ExplorerShortcut.ForSavedMatches\(item, UnityMenuName, matches\)[^]*?AddMatchingEntries\(menu, item, entries\)/);
  const matches = read("ExplorerFiles").split("internal static AssetFile[] SavedRowChoices")[1].split("internal static JsonElement[] ReturnSavedMenu")[0];
  assert.match(matches, /entry.Folder \|\| entry.Edition != null \|\| !supported\(entry.Name\)[^]*?entry.SavedEditions\(\)[^]*?if \(saved.Length < 2\) return \[\]/);
  assert.match(matches, /if \(saved.Length != shared.SharedVariations.Length && entries.Length != 1\) return \[\];\s*editions.AddRange\(saved\)/);
  assert.doesNotMatch(matches, /if \(shared.Status == "一部あり"\)/);
});

test("whole product search and inventory offer a count only when a saved picker covers the product", () => {
  const whole = actions.slice(actions.indexOf("if (entries.Length == 0)"), actions.indexOf("if (ExplorerEntry.SoleSavedEdition("));
  assert.match(whole, /SoleProductEdition[^]*?ExplorerLabels.SavedUnityChoices\(item, UnityMenuName, workspace.State.RemoteConfigured\) is \{ \} choices\)\s*return SavedPickerButton\(item, choices.Caption, choices.Hint,\s*\(\) => ExplorerShortcut.ForSavedPicker\(item, UnityMenuName, choices\)\);[^]*?return FileShortcut\(item, compact: true, showRemote: true\)/);
  assert.match(picker, /AutomationProperties.SetName\(button, hint\);\s*ToolTipService.SetToolTip\(button, hint\)/);
});

test("the card picker verifies live scope before opening the existing source and inspection flow", () => {
  assert.match(picker, /button.Click \+=[^]*?busy \|\| !button.IsLoaded \|\| owner == null \|\| owner != client.Host[^]*?!ReferenceEquals\(state, workspace.State\) \|\| current\?\.Invoke\(\) == false\) return;/);
  assert.match(picker, /pendingPreview = null;\s*LiveWork\("配布ファイルを選択", \(\) => OpenProductFiles\(item.Id, item.Title, scope: scope\(\)\)/);
  assert.doesNotMatch(picker, /ShowPanelProduct|UnityImport\(|Host.Send|workspace.Selected|remoteHints/);
  assert.match(read("QuickFiles"), /scope\?\.CheckSavedPicker\(files\);[^]*?scope.Local\(sources\)[^]*?scope\?\.SavedPicker == true[^]*?await PickUnityFile\(/);
});
