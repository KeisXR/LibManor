import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const row = read("AssetRow.cs");
const quick = read("QuickFiles.cs");

test("multi-name results and download status recheck the matching edition before opening it", () => {
  ordered(quick, "row.DirectMatch is { IsEdition: true } matched", "OpenScopedEdition(button, row.Item, row.Entries",
    "button.DataContext == row && CurrentFileRow(row)", "await FileChoices(item.Id, default)", "if (!Current()) return;",
    "requiresMissing && !RemoteStillMissing(item.Id)", "ExplorerEntry.StillMatchingEdition",
    "ExplorerEntry.ForStatus(available, item.FolderNames, entries)", "await FileActions(", "return;",
    "await OpenResolvedEdition(item, edition, available");
  ordered(read("DownloadStatusActions.cs"), "DescribeEdition(button, edition)", "OpenScopedEdition(button, item, entries",
    "ExplorerEntry.SoleProductEdition", "if (file.IsEdition) return ScopedEditionButton",
    "DescribeEdition(choose, candidate)", "RemoteStillMissing(item.Id)", "OpenScopedEdition(choose, item, entries");
});

function ordered(text, ...values) {
  let start = 0;
  for (const value of values) {
    const index = text.indexOf(value, start);
    assert.ok(index >= start, value);
    start = index + value.length;
  }
}

test("a sole saved edition is named before the Unity button on unfiltered lists and tiles", () => {
  ordered(row, "live && value.Length == 0", "ExplorerEntry.SoleProductEdition(Item, MainPage.UnityMenuName, remoteConfigured)",
    "ShowMatch => Entries.Length == 0 && DirectMatch == null", "ExplorerLabels.Caption(Item, Entries, DirectMatch)",
    "TileSubtitle => ShowMatch == Visibility.Collapsed ? Shop : MatchCaption", "exact.Variation", "exact.Name");
  ordered(read("ExplorerLabels.cs"), "entries.Length == 0", "IsEdition: true", "direct.Variation", "direct.Name", "ほかの版は未取得");
  ordered(read("MainPage.xaml"), "MatchCaption,Mode=OneWay", "ShowMatch,Mode=OneWay", "TileSubtitle,Mode=OneWay");
});

test("the product shortcut checks remote freshness and the entire edition listing again before import", () => {
  ordered(row, "Entries.Length == 0 && live && remoteConfigured", "DirectMatch = confirmedMissing",
    "ExplorerEntry.SoleProductEdition", "RequiresMissingHint = DirectMatch != null", "nameof(ShowMatch)", "nameof(MatchCaption)", "nameof(TileSubtitle)");
  ordered(quick, "row.PendingLocalCheck", "row.Entries.Length == 0 && row.DirectMatch is { IsEdition: true } productEdition",
    "row.RequiresMissingHint && !RemoteStillMissing(row.Item.Id)", "RunFileShortcut(row.Item, null, true)",
    "OpenVerifiedEdition(row.Item, productEdition", "productRow: row", "if (productRow != null)",
    "CurrentFileRow(productRow)", "productRow.DirectMatch != edition", "RemoteStillMissing(item.Id)",
    "ExplorerEntry.StillSoleEdition(item, available, edition, UnityMenuName)", "await FileActions(", "return;",
    "ExplorerEntry.ResolveEdition(available, edition)", "await UnityImport(");
});
