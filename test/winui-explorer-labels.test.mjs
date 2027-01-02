import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const xaml = read("native/LibManor/MainPage.xaml");
const labels = read("native/LibManor/ExplorerLabels.cs");
const row = read("native/LibManor/AssetRow.cs");

test("the selected sort fits the longest React label beside the native chevron", () => {
  const reference = read("src/pages/AssetsPage.tsx").split('<option value="title">')[1].split("</select>")[0];
  const expected = Array.from((">" + reference).matchAll(/>([^<]+)<\/option>/g), m => m[1]);
  const sort = xaml.split('<ComboBox x:Name="SortBy"')[1].split("</ComboBox>")[0];
  assert.deepEqual(Array.from(sort.matchAll(/ComboBoxItem Content="([^"]+)"/g), m => m[1]), expected);
  const [, left, , right] = sort.match(/Padding="(\d+),(\d+),(\d+),\d+"/).map(Number);
  const width = Number(sort.match(/ Width="(\d+)"/)[1]);
  const font = Number(sort.match(/ FontSize="(\d+)"/)[1]);
  assert.ok(width - left - right - 32 >= font * Math.max(...expected.map(label => label.length)));
});

test("the tile keeps shop and edition information directly under the title", () => {
  const tile = xaml.split('<DataTemplate x:Key="Tile"')[1].split("</DataTemplate>")[0];
  assert.match(tile, /Text="\{x:Bind TileSubtitle,Mode=OneWay\}"[^>]*VerticalAlignment="Top"[^>]*ToolTipService.ToolTip="\{x:Bind TileSubtitle,Mode=OneWay\}"/);
});

test("explorer marks follow the React product title and do not include unrelated edition labels", () => {
  const reference = read("src/pages/AvatarDetailPage.tsx").split("<h3 title={item.title}>")[1].split("{unityInstall &&")[0];
  const expected = Array.from(reference.matchAll(/>([^<]+)<\/span>/g), m => m[1]);
  assert.deepEqual(expected, ["手動", "対応版未設定", "非公開", "無料", "R-18"]);
  assert.deepEqual(Array.from(labels.matchAll(/yield return "([^"]+)"/g), m => m[1]), expected);
  assert.match(row, /ExplorerLabels.Marks\(Item\)[\s\S]*?if \(Item.IsAdult\) Badge\("R-18", true\)/);
  assert.match(labels, /if \(entry.Folder\) return entry.Label;[\s\S]*?f.Name == entry.Name/);
});

test("both views show the shared heading, allow avatar navigation and retain the direct file button", () => {
  const views = [...xaml.matchAll(/<DataTemplate x:Key="(?:Row|Tile)"[^>]*>([\s\S]*?)<\/DataTemplate>/g)];
  assert.equal(views.length, 2);
  for (const [, view] of views) {
    assert.match(view, /Content="\{x:Bind Heading\}"/);
    assert.match(view, /IsTabStop="\{x:Bind HasTarget\}"\s+IsHitTestVisible="\{x:Bind HasTarget\}"\s+Click="AvatarRow"/);
    assert.match(view, /Click="OpenRowFiles"[\s\S]*?Click="QuickAddRow"[\s\S]*?Click="PreviewRow"[\s\S]*?Click="BoothRow"/);
    assert.match(view, /AutomationProperties.Name="\{x:Bind PreviewHint\}"/);
  }
  assert.match(read("native/LibManor/Workspace.cs"), /item.FileDetails.Select\(f => f.EditionLabels\)/);
});

test("the first avatar remains a link and the count has its own keyboard action in both views", () => {
  const react = read("src/pages/AvatarDetailPage.tsx");
  assert.match(react, /avatars\[0\]\.displayName[\s\S]*?avatars\.length - 1/);
  const views = [...xaml.matchAll(/<DataTemplate x:Key="(?:Row|Tile)"[^>]*>([\s\S]*?)<\/DataTemplate>/g)];
  assert.equal(views.length, 2);
  for (const [, view] of views) {
    assert.match(view, /Click="AvatarRow"[\s\S]*?TextTrimming="CharacterEllipsis"[\s\S]*?<\/Button>\s*<Button Grid.Column="1"[^>]+Content="\{x:Bind MoreTargetCount\}"[^>]+Visibility="\{x:Bind MoreTargets\}"[^>]+Click="MoreAvatars"[^>]+AutomationProperties.Name="\{x:Bind MoreTargetHint\}"/);
  }
  const commands = read("native/LibManor/ExplorerCommands.cs");
  const picker = commands.split("void MoreAvatars(")[1].split("void BoothRow(")[0];
  assert.match(picker, /ExplorerLabels.OtherAvatars\(state, row.Item\)/);
  assert.match(picker, /query.WatchFilter\(Draw\)/);
  assert.match(picker, /anchor.IsLoaded && anchor.DataContext == row && workspace.State == state && CurrentFileRow\(row\)\)\s*OpenRowAvatar\(row, avatar\)/);
  assert.doesNotMatch(picker, /SelectProduct|workspace\.Select\(|Launch|UnityImport/);
});

test("opening either compatible avatar link restores its own visible row without changing selection", () => {
  const commands = read("native/LibManor/ExplorerCommands.cs");
  const links = commands.split("void OpenRowAvatar(")[1].split("void BoothRow(")[0];
  assert.match(links, /if \(!CurrentFileRow\(row\)\) return;[^]*?if \(!IsExplorer\) \{ OpenAvatar\(avatar\); return; \}/);
  assert.match(links, /openingAvatarLink = \(row, workspace.State.KeyFor\(avatar\)\);\s*try \{ OpenAvatar\(avatar\); \}\s*finally \{ openingAvatarLink = null; \}/);
  assert.equal(links.match(/OpenRowAvatar\(row, avatar\);/g)?.length, 2);
  assert.doesNotMatch(links, /SelectProduct\(|workspace\.Select\(|ClearSelection\(/);
  const position = read("native/LibManor/ExplorerPosition.cs");
  assert.match(position, /if \(y >= viewport \|\| y \+ height <= 0\) continue;[^]*?ReferenceEquals\(link.Row, row\)[^]*?cursor, true, link.Key\);[^]*?workspace.IsSelected\(row.Item.Id\)/);
  assert.match(position, /position.Focus && index >= 0 && rows\[index\].Item.Id == anchor\?\.Id/);
  assert.match(position, /!row.HasTarget \|\| !row.Item.AvatarKeys.Contains\(key\)[^]*?Visibility.Collapsed[^]*?ReferenceEquals\(button.DataContext, row\)[^]*?RowAvatarLink" or "TileAvatarLink"[^]*?row.MoreTargetHint/);
  assert.match(position, /if \(focus && !FocusAvatarLink\(container, item, position\?\.AvatarKey\)\) container.Focus\(FocusState.Keyboard\)/);
});

test("a recycled avatar link follows its own pointer and its current target in both views", () => {
  assert.match(read("src/assetExplorer.css"), /\.asset-target a:hover\s*\{\s*text-decoration: underline;/);
  assert.match(row, /class AvatarLinkDecoration : IValueConverter[^]*?value is true \? TextDecorations\.Underline : TextDecorations\.None;/);
  assert.ok(xaml.includes('<local:AvatarLinkDecoration x:Key="AvatarLinkDecoration"/>'));
  for (const key of ["Row", "Tile"]) {
    const view = xaml.split('<DataTemplate x:Key="' + key + '"')[1].split("</DataTemplate>")[0];
    const link = view.split('<Button x:Name="' + key + 'AvatarLink"')[1].split("</Button>")[0];
    assert.match(link, /IsHitTestVisible="\{x:Bind HasTarget\}"\s+Click="AvatarRow"/);
    assert.match(link, /<TextBlock Text="\{x:Bind Target\}" TextTrimming="CharacterEllipsis"/);
    assert.ok(link.includes('TextDecorations="{Binding IsPointerOver, ElementName=' + key + 'AvatarLink, Converter={StaticResource AvatarLinkDecoration}}"'));
    assert.equal(view.match(/TextDecorations=/g)?.length, 1);
    assert.doesNotMatch(link, /PointerEntered|PointerExited|Background=/);
  }
});

test("the avatar count offers the existing explorer filter beside each detail link", () => {
  const picker = read("native/LibManor/ExplorerCommands.cs").split("void MoreAvatars(")[1].split("void BoothRow(")[0];
  assert.match(picker, /if \(!IsExplorer \|\| ProductLink\) return button;[\s\S]*?var key = state\.KeyFor\(avatar\)/);
  assert.match(picker, /var active = originalFilter == key;[\s\S]*?active \? "解除" : "絞り込み"/);
  assert.match(picker, /var filter = FileLink\([\s\S]*?!anchor\.IsLoaded \|\| anchor\.DataContext != row \|\| workspace\.State != state \|\|\s*!CurrentFileRow\(row\) \|\| !IsExplorer \|\| ProductLink \|\| workspace\.Avatar != originalFilter\) return;/);
  assert.match(picker, /Navigate\(route, \(\) => workspace\.Avatar = active \? "" : key\);/);
  assert.match(picker, /AutomationProperties\.SetName\(filter, hint\);[\s\S]*?return InspectorLine\(button, filter\);/);
  assert.doesNotMatch(picker, /ApplyFilters|ResetFilters|ClearSelection|workspace\.(?:Query|Scope|Genre)\s*=/);
});
