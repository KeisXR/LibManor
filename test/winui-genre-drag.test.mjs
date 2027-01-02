import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name, import.meta.url), "utf8");
const navigation = read("Navigation.cs");
const pins = read("Pins.cs");
const drag = read("SetDrag.cs");
const dialog = read("Menus.cs").split("private async Task Classify(")[1];

test("the narrow strip keeps empty genres and accepts the same drops as the column", () => {
  const link = navigation.slice(navigation.indexOf("private ListViewItem GenreLink"), navigation.indexOf("private void PickAvatars"));
  assert.match(link, /canMove = count.HasValue && title is not \("すべて" or "未分類" or "無料"\) && workspace.CurrentSet == null/);
  assert.match(link, /if \(canMove\) GenreDrop\(item, title, workspace.IsWorld\)/);
  assert.match(link, /if \(chips && count.HasValue\)[\s\S]*?if \(canMove\) GenreDrop\(chip, title, workspace.IsWorld\)/);
  assert.doesNotMatch(link, /count > 0/);
  assert.match(navigation, /Chips.Children.OfType<[^>]*ToggleButton>\(\)/);
});

test("only explorer drags offer the other kind, in a separate non-navigating group", () => {
  assert.match(drag, /if \(allowGenre && IsExplorer && workspace.CurrentSet == null\)[\s\S]*?genreDrag = new\(client, state, workspace.IsWorld\);\s*ShowOtherGenres\(\);/);
  assert.match(pins, /SearchMatch: not null[\s\S]*?StartSetDrag\(e, hit.Item, \[hit.Item\], false\)/);
  const group = pins.slice(pins.indexOf("private void ShowOtherGenres"), pins.indexOf("private void ScrollGenreDrag"));
  assert.match(group, /if \(client.Host == null\) return;\s*bool toWorld = !workspace.IsWorld;\s*var choices = toWorld \? workspace.State.WorldGenres : workspace.State.AssetGenres/);
  assert.match(group, /GenreDrop\(target, genre, toWorld\)[\s\S]*?if \(chips\) Chips.Children.Add\(group\);\s*else Genres.Footer = group/);
  assert.doesNotMatch(group, /SwitchGenre|\.Click \+=|Genres.Items.Add/);
  assert.match(navigation, /if \(CurrentGenreDrag\(\)\) ShowOtherGenres\(\)/);
});

test("cancelling, dropping or leaving the source clears transient targets, scroll and highlight", () => {
  assert.match(pins, /FinishProductDrag\([^)]*\) => ClearProductDrag\(\)/);
  assert.match(read("MainPage.xaml"), /DragStarting="StartProductDrag" DropCompleted="FinishProductDrag"/);
  assert.match(drag, /private void ClearProductDrag\(\)\s*\{\s*dragging = \[\];\s*genreDrag = null;\s*ClearGenreTargets\(\);/);
  assert.match(pins, /DragOver -= ScrollGenreDrag[\s\S]*?Highlight\(highlightedGenre, false\)[\s\S]*?Genres.Footer = null[\s\S]*?Chips.Children.Remove\(otherGenres\)/);
  assert.match(pins, /drag.Owner == client && drag.State == workspace.State && drag.FromWorld == workspace.IsWorld/);
  assert.match(navigation, /if \(genreDrag != null && !CurrentGenreDrag\(\)\) ClearProductDrag\(\)/);
});

test("a cross-kind drop only preselects the existing reviewed classification operation", () => {
  assert.match(pins, /!busy && CurrentGenreDrag\(\) && dragging.Length > 0 &&\s*e.AllowedOperations.HasFlag\(DataPackageOperation.Move\)/);
  assert.match(pins, /target.Drop \+= async [\s\S]*?if \(!CanMove\(e\)\) return;[\s\S]*?ClearProductDrag\(\);\s*await Classify\(products, genre, toWorld\);/);
  assert.match(dialog, /initialKind = \(destinationWorld \?\? fromWorld\) \? 1 : 0;\s*if \(initialKind != origin && owner.Host == null\) return;/);
  assert.match(dialog, /SelectedIndex = initialKind[\s\S]*?kind.SelectedIndex == origin &&[\s\S]*?if \(kind.SelectedIndex != initialKind\) return;[\s\S]*?string initial = destination \?\?/);
  assert.match(dialog, /await dialog.ShowAsync\(\) != ContentDialogResult.Primary[\s\S]*?owner != client[\s\S]*?snapshot != workspace.State[\s\S]*?MoveFromMenu[\s\S]*?ClassifyAsync\(ids, choice, targetKind\)/);
});
