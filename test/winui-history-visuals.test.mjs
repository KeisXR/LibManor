// Compare the WinUI view wiring with the original timeline. Host and engine
// tests cover actual image decoding, the trial store and point validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const history = read("native/LibManor/ProjectHistoryTrial.cs");
const visuals = read("native/LibManor/ProjectHistoryVisuals.cs");
const regular = read("native/LibManor/ProjectHistory.cs");
const comparison = read("native/LibManor/ProjectHistoryVisualComparison.cs");
const react = read("src/components/LocalHistoryTimeline.tsx");
const album = read("src/components/localHistory/HistoryAlbumView.tsx");
const timeline = read("src/components/localHistory/VisualTimelineView.tsx");

function ordered(text, ...parts) {
  let cursor = 0;
  for (const part of parts) {
    const at = text.indexOf(part, cursor);
    assert.notEqual(at, -1, part);
    cursor = at + part.length;
  }
}

test("trial visual history preserves the recorded points and follows the 2.x view order", () => {
  ordered(history, 'args["op"] = "historyWork"', 'args["id"] = project.Id', 'args["action"] = action',
    'if (state is not ("active" or "paused"))', 'Send("points"', "Timeline(result, points)",
    'Rows("incompleteExports")', "body.Children.Add(records)", "if (DesktopHost.IsTrial) _ = LoadVisuals(");
  ordered(visuals, 'Send("visuals")', "if (!Current()) return", "VisualViews(area, records", "catch (Exception",
    "records.Visibility = Visibility.Visible");
  for (const view of [react, visuals]) ordered(view, "タイムライン", "2時点比較", "アルバム", "一覧表示");
  for (const label of ["成長ギャラリー", "変遷スクラブ", "節目とお気に入り", "初期と比較"])
    assert.ok(album.includes(label) && visuals.includes(label), label);
  for (const label of ["全身", "顔アップ", "両方", "復元できる時点", "お気に入り・保護", "導入前・手動"])
    assert.ok(timeline.includes(label) && visuals.includes(label), label);
  assert.doesNotMatch(regular, /visualStar|visualAttach|visualCompare|LoadVisuals/);
});

test("trial filters count the current avatar's records before grouping and switch the album in one click", () => {
  ordered(timeline, "const filterCounts = useMemo", "for (const item of avatarItems)", "filterCounts[opt.value]");
  ordered(album, "const filterCounts = useMemo", "for (const item of chronologicalItems)", 'aria-label="アルバム絞り込み"',
    "setAlbumFilter(opt.value)", "setScrubIndex(0)", "filterCounts[opt.value]");
  ordered(visuals, 'items.Where(item => item.Text("avatarId") == photoAvatar)', "PhotoBrowser(content, avatar, scoped",
    "bool InFilter(JsonElement item, int choice)", "PhotoCanRestore(item, attached)",
    "scoped.Count(item => InFilter(item, index))", "album ? albumFilter : timelineFilter",
    "void SelectFilter(int index)", "if (album) albumFilter = index;", "else timelineFilter = index;",
    'photoOffset = 0;', 'scrubId = "";', "draw();",
    'LibraryPages.Choices("アルバム絞り込み", options, filter, SelectFilter)',
    "new ComboBox { ItemsSource = options", 'SetName(pickFilter, "表示絞り込み")',
    "bool Matches(JsonElement item) => InFilter(item, filter)", "ordered.Where(Matches)",
    '"絞り込みを解除", () => SelectFilter(0)', "AlbumScrub(content, rows", "HistoryVisualDisplay.GroupLooks(rows)");
  const filter = visuals.split("void SelectFilter(int index)")[1].split("var segments")[0];
  assert.doesNotMatch(filter, /ClearComparison|Send\(|Restore\(|StarPhoto|Job\(/);
});

test("an album without an initial image uses the first captured automatic photo before any manual upload", () => {
  ordered(album, 'item.reason === "initial"', 'item.kind === "auto_capture"', "firstAuto?.visualId ?? chronologicalItems[0]");
  ordered(visuals, "album ? scoped.Reverse().ToArray() : scoped",
    'i.Text("reason") == "initial" && !i.Flag("uncapturedPoint")',
    'i.Text("kind") == "auto_capture" && !i.Flag("uncapturedPoint")',
    'ordered.FirstOrDefault(i => !i.Flag("uncapturedPoint"))', 'firstId = first.Text("visualId")',
    'Favorite() || Manual() || item.Text("reason") == "initial"', 'item.Text("visualId") == firstId',
    'avatar.Text("coverVisualId")', "ordered.Where(Matches)", 'album && firstId != "" && firstId != id',
    '"初期と比較", () => initial(firstId, id)');
});

test("a first photo can be added to the project album; binding a generation is an explicit choice", () => {
  ordered(visuals, 'Action("お気に入り写真を追加…"', "if (mode == PhotoMode.List)", "content.Children.Add(add)",
    "if (scoped.Length == 0)");
  const attach = visuals.slice(visuals.indexOf("private async Task AttachPhoto"), visuals.indexOf("private async Task StarPhoto"));
  ordered(attach, "await page.PickPicture()", "string.IsNullOrEmpty(filePath) || !Active", "改変アルバム",
    '.Prepend("写真だけを残す")', "SelectedIndex = 0", "写真だけからはプロジェクトを復元できません",
    'page.Prompt("お気に入り写真を追加"', "await dialog.ShowAsync() != ContentDialogResult.Primary || !Active",
    'avatars.Length == 0 ? ""', '["filePath"] = filePath', '["avatarId"] = avatar', '["confirmed"] = true',
    'if (target.SelectedIndex > 0) args["pointId"]', 'Send("visualAttach", args)', 'item.Text("pointId") !=',
    'photoAvatar = item.Text("avatarId")', "ClearComparison()");
  assert.doesNotMatch(attach, /HistoryVisualImage\(|File\.|Directory\.|new Uri\(/);
  assert.doesNotMatch(visuals, /\["(?:trackingId|storePath|historyRoot|promoteWorkingBackup|projectPath)"\]/);
});

test("stars never promote backups, and photos alone cannot open a restore plan", () => {
  ordered(visuals, 'if (item.Flag("uncapturedPoint") || item.Text("avatarId") != photoAvatar',
    'Send("visualStar"', '["visualId"] = item.Text("visualId")', '["starred"] = starred', '["confirmed"] = true',
    'saved.Text("visualId") != item.Text("visualId")', 'saved.Text("avatarId") != photoAvatar');
  assert.doesNotMatch(visuals, /[pP]romote|Send\("protect"|Job\("export"/);
  ordered(visuals, 'item.Text("pointStatus") != "missing"',
    'item.Text("restoreState") is ("restorable" or "working_backup" or "manual_attached_live")',
    'attached.ContainsKey(item.Text("pointId"))', 'bool restorable = PhotoCanRestore(item, attached)',
    'star.IsEnabled = !item.Flag("uncapturedPoint")', 'if (restorable)', 'Restore(attached[item.Text("pointId")], item)');
  ordered(visuals, '"faceCloseupThumbPath" : "fullBodyThumbPath"', 'if (item.Flag("uncapturedPoint")) path = ""',
    "HistoryVisualImage(path,", "const int pageSize = 12", "LibraryPages.Tiles(cards,");
});

test("switching avatars clears the pair, and stale or mismatched comparisons are discarded", () => {
  ordered(visuals, "avatarPicker.SelectionChanged", 'photoAvatar = avatars[index].Text("avatarId")',
    "ClearComparison()", "photoOffset = 0", "VisualCompare(content, scoped, ticket, attached)",
    "rightPhoto = id; Switch(PhotoMode.Compare)");
  ordered(visuals, "beforeCompare = page.CurrentScroll()?.VerticalOffset", "ChangeView(null, beforeCompare");
  ordered(visuals, "int request = ++compareRevision", "revision == ticket && compareRevision == request",
    "if (leftId == rightId)", "if (!Current()) return", 'Send("visualCompare"', '["leftId"] = leftId', '["rightId"] = rightId',
    '["avatarId"] = avatar', "if (!Current()) return", 'data.Text("avatarId") != avatar',
    'first.Text("visualId") != leftId', 'second.Text("visualId") != rightId',
    'first.Text("avatarId") != avatar', 'second.Text("avatarId") != avatar', "HistoryVisualComparison(data, options)");
  assert.doesNotMatch(visuals.slice(visuals.indexOf("private void VisualCompare")), /ShowAsync\(|ContentDialog/);
});

test("only an untracked first view may prefer a confirmed read-only trial timeline", () => {
  ordered(regular, 'initial ? () =>', 'initial = false', 'ticket == 1', 'info.Text("state") == "untracked"',
    'info.Text("warning") == ""', '["op"] = "projectHistory"', '["trialHistory"] = true',
    'Active() && trial.Flag("trialHistory")', 'trial.TryGetProperty("timeline"', 'showTrial()');
});

test("the two photos keep their comparison mode and are clipped after each viewport is measured", () => {
  ordered(visuals, "var options = new VisualComparisonOptions()", "async Task CompareSelection()",
    "HistoryVisualComparison(data, options)", "comparison.Loaded", "ShowSection(content)", "output.Children.Add(comparison)");
  ordered(comparison, "frames.Any(f => f.Viewport.ActualWidth <= 0)", "viewport.Clip =",
    "overlay = !incomplete && options.Overlay", "viewport.SizeChanged", "Layout()", "mode.Mark(overlay ? 0 : 1)");
  assert.match(comparison, /options\.Zoom = scale\.Value/);
  assert.match(comparison, /options\.Boundary = split\.Value/);
});
