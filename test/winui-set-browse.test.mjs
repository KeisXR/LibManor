import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");
const page = native("SetPages");
const react = read("src/pages/AssetSetsPage.tsx");
const panel = native("PanelSets");
const routes = native("Routes");

test("opening or duplicating from the Sets panel keeps the center page, search and editing target", () => {
  const reference = read("src/components/AssetSetPanel.tsx");
  assert.match(reference, /label: "開く"[^]*?onSelect: \(\) => onSelect\(set.id\)[^]*?label: "セット詳細ページを開く"/);
  assert.match(reference, /type: "duplicate", setId: set.id[^]*?if \(createdId\) onSelect\(createdId\)/);
  const menus = native("Menus");
  assert.match(menus, /stayOnPage && browsedSetId != set.Id[^]*?ActionItem\(menu, "開く"[^]*?InSetTab\(\) && workspace.State.Sets.Contains\(set\)\) BrowseSet\(set.Id\)[^]*?stayOnPage \? "セット詳細ページを開く" : "セットを開く"/);
  const duplicate = menus.slice(menus.indexOf('ActionItem(menu, "複製"'), menus.indexOf('ActionItem(menu, "セットを削除"'));
  assert.match(duplicate, /previous = browsedSetId[^]*?query = panelSetQuery[^]*?await Change\(\(\) => owner.DuplicateAsync\(set.Id\)[^]*?client != owner \|\| workspace.State != result[^]*?if \(!stayOnPage\) OpenSet\(id\);\s*else if \(InSetTab\(\) && browsedSetId == previous && panelSetQuery == query\) BrowseSet\(id\)/);
  assert.doesNotMatch(duplicate, /BeginEditing|Navigate\(|panelSetQuery = [^=]|ClearSelection/);
});

test("the panel switcher shows each set's cover and entry total, switching only by the chosen id", () => {
  assert.match(read("src/components/AssetSetPanel.tsx"), /function SetSwitcherMenu[^]*?aria-checked=\{set.id === currentId\}[^]*?<SetCover set=\{set\} size=\{22\}[^]*?setTotalCount\(set\)/);
  assert.match(read("src/assetSetPanel.ts"), /return set.entries.length \+ set.folders.reduce\(\(sum, folder\) => sum \+ folder.entries.length/);
  assert.match(panel, /PanelSetCount\(AssetSet set\) => set.RootIds.Length \+ set.Folders.Sum\(folder => folder.Ids.Length\)/);
  assert.match(panel, /Targets\(set\)[^]*?PanelSetCount\(set\)[^]*?・フォルダ\{set.Folders.Length\}/);
  const picker = panel.slice(panel.indexOf("private void ShowPanelSetSwitcher"), panel.indexOf("private Button InspectorIcon"));
  assert.match(picker, /SetBrowseIndex.BrowseOrder\(state.Sets\)[^]*?PanelSetCount\(set\)[^]*?cover.Loaded[^]*?LibraryPages.Cover\(set, [^\n]*, 22\)[^]*?row.Tag = set.Id[^]*?if \(set.Id == current.Id\) list.SelectedItem = row/);
  assert.match(picker, /list.ItemClick[^]*?anchor.IsLoaded[^]*?workspace.State == state[^]*?browsedSetId == current.Id[^]*?e.ClickedItem is Grid \{ Tag: string id \}[^]*?BrowseSet\(id\)/);
  assert.doesNotMatch(picker, /SelectionChanged|OpenSet\(|BeginEditing\(/);
});

test("the Sets tab groups each destination by genre, while pinned editing keeps the stored order", () => {
  const reference = read("src/components/AssetSetPanel.tsx");
  assert.match(reference, /groupEntriesByGenre\(entries, controller.items\)[^]*?groups.map\(\(group\)[^]*?group.label[^]*?group.entries.length[^]*?showGenre=\{false\}/);
  assert.match(reference, /asset-set-pinned-list[^]*?entries.map\(\(entry\)[^]*?showGenre\s/);
  assert.match(read("src/assetSetPanel.ts"), /GENRE_ORDER[^]*?ASSET_GENRES[^]*?WORLD_GENRES[^]*?groupEntriesByGenre[^]*?key === "unset"[^]*?未設定/);
  const groups = native("SetBrowseIndex");
  assert.match(groups, /item\?\.Genre[^]*?"未分類" \? label : "未設定"/);
  assert.match(groups, /state.AssetGenres.Concat\(state.WorldGenres\)[^]*?label == "未設定"\) return genres.Length \+ 1;[^]*?GroupBy\(entry => GenreLabel\(products\[entry.Id\].FirstOrDefault\(\)\)\)[^]*?OrderBy\(group => Rank\(group.Key\)\).ThenBy\(group => group.Key, SetNames\)/);
  assert.match(panel, /DrawSetEntries\(entries, set, products,[^]*?editingFolderId, grouped: false\)/);
  assert.match(panel, /var ids = set.IdsIn\(folderId\);[^]*?if \(!grouped\) AppendBatch\(host, ids,[^]*?else AppendBatch\(host, SetBrowseIndex.GroupEntries\(workspace.State, products, ids\)[^]*?if \(entry.HeadingCount == 0\) return row;[^]*?InspectorHeading\(entry.Genre, 13\)[^]*?entry.HeadingCount:N0/);
  assert.match(panel, /grouped \? \(item.Shop.Length > 0 \? item.Shop : "ショップ未設定"\) : SetBrowseIndex.GenreLabel\(item\)[^]*?ファイル\{recorded.Length\}件[^]*?recorded.Prepend\(item.Title\)/);
});

test("moving a grouped row targets the adjacent visible genre entry in the same folder", () => {
  const move = native("SetFolders").split("private void ProductOrderMenu(")[1].split("private FrameworkElement FolderSection(")[0];
  assert.match(panel, /ProductOrderMenu\(menu, set, folderId, id, position\)/);
  assert.match(native("SetBrowseIndex"), /entries\[i - 1\].Index : -1[^]*?entries\[i \+ 1\].Index : -1/);
  assert.match(move, /if \(set.ReadOnly\) return;[^]*?if \(!workspace.State.Sets.Contains\(set\)\) return;[^]*?client.MoveSetProductAsync\(set.Id, id, folderId, target, position\)/);
  assert.match(move, /grouped\?\.Above \?\? index - 1[^]*?grouped\?\.Below \?\? index \+ 1[^]*?Move\(folderId, above\), above >= 0[^]*?Move\(folderId, below\), below >= 0 && below < ids.Length/);
  assert.match(native("SetDetailPage"), /ProductOrderMenu\(menu, set, folderId, id\);/);
});

test("set browsing keeps React edit recency independent of visits and persists only the layout", () => {
  assert.match(react, /tab === "recent" \? compareRecent : comparePinnedSets/);
  assert.match(page, /index\.Filter\(pos.Query, ui.SetTab, ui.SetTarget\)/);
  assert.doesNotMatch(page + panel + routes + native("LibraryPages"), /MarkSetOpened/);
  assert.match(page, /saveMode\(list\)/);
  assert.match(routes, /prefs\.SetList, value => \{ prefs\.SetList = value; SchedulePreferences\(\);/);
  assert.doesNotMatch(native("Preferences"), /SetTarget|SetTab|panelSetQuery/);
});

test("entering Generic clears the avatar filter without losing the search when returning to All", () => {
  assert.match(react, /setTab\(key\);\s*if \(key === "generic"\) setAvatarFilter\(""\)/);
  assert.match(react, /tab !== "generic" && avatarFilter/);
  assert.match(page, /create\(ui.SetTab == 3 \|\| ui.SetTarget is "" or "\*"/);
  const tabs = page.slice(page.indexOf("tabs = Choices("), page.indexOf("header.Children.Add(tabs)"));
  assert.match(tabs, /if \(selected == 3\)\s*\{\s*ui.SetTarget = "";\s*filter.SelectedIndex = 0;\s*\}\s*ui.SetTab = selected;\s*Filter\(true\)/);
  assert.doesNotMatch(tabs, /pos.Query\s*=|search.Text\s*=|Reset\(/);
  assert.match(page, /if \(ui.SetTarget == target\) return;/);
  assert.match(page, /targets.Insert\(0, ui.SetTarget\)/);
});

test("the cover and row show all targets on hover and keep the update count clear of the summary", () => {
  assert.match(react, /const targetTitle = set.avatarIds.length > 0[^]*?set.avatarIds.map/);
  assert.equal(react.match(/title=\{[^}\n]+set.name\}（\$\{targetTitle\}）/g)?.length, 2);
  assert.match(react, /size=\{44\} className="as-row-cover"[^]*?as-list-name-row[^]*?as-pending-badge[^]*?as-list-meta/);
  const tile = page.slice(page.indexOf("FrameworkElement Tile("), page.indexOf("void Draw("));
  assert.match(tile, /s.AvatarIds.Length <= 2 \? target :\s*string.Join\("・", s.AvatarIds.Select\(id => names.GetValueOrDefault\(id, id\)\)\)/);
  assert.match(tile, /list \? 44 : 208[^]*?if \(list && pending > 0\)[^]*?Line\(title, badge\)[^]*?Text\(target \+ details, 12, true\)/);
  assert.match(tile, /var hint = allTargets \+ details \+ \(pending > 0[^]*?Card\(s.Name, hint, content[^]*?!list && pending > 0[^]*?Child = Text\(updates, 12\)/);
  assert.doesNotMatch(tile, /SetHelpText\(open,/);
  assert.match(native("LibraryPages"), /AutomationProperties.SetHelpText\(button, meta\);\s*ToolTipService.SetToolTip\(button, .*meta/);
});

test("Shift+F10 and the menu key use the same set menu as the row context click", () => {
  assert.match(react, /const setMenuProps = contextMenuProps\([^]*?buildSetContextMenuEntries\(set, controller, onError\)/);
  assert.match(read("src/components/ContextMenu.tsx"), /event.key === "ContextMenu" \|\| \(event.key === "F10" && event.shiftKey\)/);
  assert.match(page, /card.RightTapped[^]*?showMenu\(card, s\);[^]*?card.KeyDown[^]*?e.Handled \|\| Down\(VirtualKey.Control\) \|\| Down\(VirtualKey.Menu\)[^]*?VirtualKey.Application[^]*?VirtualKey.F10 && Down\(VirtualKey.Shift\)[^]*?e.Handled = true;\s*if \(!e.KeyStatus.WasKeyDown\) showMenu\(card, s\)/);
});

test("the main page and panel share file search, IME handling and writable drop destinations", () => {
  assert.match(panel, /index\.Filter\(panelSetQuery\)/);
  for (const source of [page, panel]) assert.match(source, /search\.WatchSetFilter\(/);
  assert.match(native("FilterTextBox"), /input.Composing \|\| e.Key != Windows.System.VirtualKey.Escape/);
  assert.match(page, /if \(!s.ReadOnly\) bindDrop\(card, s\)/);
  assert.match(routes, /=> BindSetDrop\(card, set\)/);
  assert.match(native("AvatarDetailView"), /if \(!s.ReadOnly\) BindSetDrop\(card, s\)/);
  assert.match(panel, /if \(!set.ReadOnly\) BindSetDrop\(row, set\)/);
});
