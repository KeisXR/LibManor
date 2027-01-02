import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL(`../native/LibManor/${name}.cs`, import.meta.url), "utf8");
const detail = read("AvatarDetailView");
const shortcut = detail.split("private Button? AvatarSavedMatches(")[1].split("private FrameworkElement AvatarItem(")[0];
const card = detail.split("private FrameworkElement AvatarItem(")[1];

test("filtered avatar cards put saved matches before set and BOOTH actions while keeping inline file rows", () => {
  assert.match(card, /actions\.Children\.Add\(savedButton \?\? FileShortcut\(item\)\);\s*}\s*else if \(client\.Host != null && fileMatch is \{ MatchedFiles\.Length: > 0 \} &&\s*AvatarSavedMatches\(item, fileMatch\)/);
  assert.match(card, /actions\.Children\.Add\(saved\);\s*shortcut = true;[\s\S]*?AvatarSetAction\(item\)[\s\S]*?BoothButton\(item\)[\s\S]*?shortcut \? 720 : 600[\s\S]*?AvatarFiles\(item, fileMatch\)/);
  assert.match(shortcut, /entries is \[var single\] && single\.SavedEditions\(\)\.Length < 2\) return null/);
});

test("whole avatar cards share search's local-first action, without broadening a file or edition match", () => {
  const react = readFileSync(new URL("../src/pages/AvatarDetailPage.tsx", import.meta.url), "utf8");
  assert.match(react, /const unityPath = savedPath \?\? remoteOpenPath[^]*?target=\{\{ path: unityPath, boothId: item.boothId \}\}/);
  assert.match(card, /bool shortcut = fileMatch == null && client.Host != null && item.Saved && item.Files.Length != 1 && item.FileDetails.Length > 0;\s*if \(shortcut\)\s*{\s*var savedButton = MixedSavedShortcut\(item,/);
  assert.match(card, /route.Kind == Screen.Avatar && route.Key == avatar.Id &&\s*\(independent \|\| context.MatchAvatarFiles\(item\) == null\), general: "Unityで開く"/);
  const mixed = read("QuickFiles").split("private Button? MixedSavedShortcut(")[1].split("private void OpenRowFiles")[0];
  assert.match(mixed, /!workspace.State.RemoteConfigured[^]*?ExplorerEntry.RemoteNames\(item, \[\], UnityMenuName\)[^]*?ExplorerLabels.LocalShortcut.Read\(item, UnityMenuName\)[^]*?TrackRemoteItem\(button, item.Id[^]*?shortcut.ForStatus\(status\)[^]*?}, names\)/);
  assert.match(mixed, /!button.IsLoaded[^]*?checks != CurrentFileChecks[^]*?!current\(button\)[^]*?!CanUseLocalAction\(item.Id, names\)[^]*?ExplorerShortcut.ForSavedPicker\(item, UnityMenuName, options\)[^]*?RecheckCard\(item, missing\)[^]*?source: FileMenuSource.Local, directMatch: local/);
  assert.doesNotMatch(mixed, /UnityImport\(|Host\.Send|ShowPanelProduct|\.FirstOrDefault\(/);
});

test("avatar overflow and context menus retain remote choices and reject a departed card", () => {
  assert.match(card, /more.Flyout = ProductMenu\([^\n]*fileMatch: fileMatch[^]*?preview.ContextFlyout = ProductMenu\([^\n]*fileMatch: fileMatch/);
  assert.match(read("ProductMenu"), /entries.Length > 0\) AddMatchingEntries[^]*?fileMatch is \{ Variation: true[^]*?商品の全ファイルを見る[^]*?else AddProductFileActions\(menu, item\)/);
  const menu = read("ProductFileMenu");
  assert.match(menu, /var avatarPage = route.Kind == Screen.Avatar \? route : null;[^]*?menu.Target as FrameworkElement[^]*?if \(avatarPage != null && \(!ReferenceEquals\(route, avatarPage\) \|\| avatarAnchor is \{ IsLoaded: false \}\)\) return false/);
  assert.match(menu, /リモートも確認してUnityで開く…[^]*?FileMenuChoices\(menu, unity, candidates[^]*?avatarPage != null\) && saved.Length > 0 && saved.Length < candidates.Length\)[^]*?リモートも含めてUnityで開く…[^]*?if \(CurrentMenu\(\)\) RunFileShortcut\(item, null, true\)/);
});

test("an empty, folder-only or missing selection cannot fall back to all product files", () => {
  assert.match(shortcut, /ExplorerEntry\.From\(match\)[\s\S]*?entries\.Where\(entry => !entry\.Folder && UnityMenuName\(entry\.Name\) &&\s*\(entry\.Saved \|\| entry\.SavedEditions\(\)\.Length > 0\)\)\.ToArray\(\)/);
  assert.match(shortcut, /if \(local\.Length == 0\) return null;\s*var button = DownloadStatusAction\(item, local\)/);
  assert.doesNotMatch(shortcut, /FileShortcut\(|OpenProductFiles\(|ShowPanelProduct|UnityImport\(|Host\.Send/);
});

test("multi-file and shared-edition matches use the existing checked picker", () => {
  assert.match(shortcut, /if \(button\?\.Flyout is MenuFlyout && local\.Length > 1\)\s*{\s*button\.Content = "Unity…"[\s\S]*?一致した保存済みファイルから選んでUnityで開く/);
  assert.match(read("SearchPage"), /match\.MatchedFiles\.Length > 0\) return AvatarSavedMatches\(item, match\)/);
  const actions = read("DownloadStatusActions");
  assert.match(actions, /SoleSavedEdition\(entries, UnityMenuName\)[\s\S]*?OpenEdition\(item, saved, true\)/);
  assert.match(actions, /menu\.Opening[\s\S]*?AddMatchingEntries\(menu, item, entries\)/);
  assert.match(read("QuickFiles"), /var matched = entries\.SelectMany\(e => e\.SavedEditions\(\)\)[^]*?var offered = matched\[entry.Name\]\.ToArray\(\);[^]*?OpenMenuEdition\(item, saved, savedMenu.Contains\(saved\) \? savedMenu : offered, localMenu: true\)/);
});
