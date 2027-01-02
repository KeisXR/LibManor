// WinUI intent contracts. The isolated host tests own path validation and real moves.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const view = read("native/LibManor/ProjectHistoryLocations.cs");
const move = read("native/LibManor/ProjectHistoryLocationsMove.cs");
const history = read("native/LibManor/ProjectHistoryTrial.cs");
const settings = read("native/LibManor/ProjectHistorySettings.cs");
const album = read("native/LibManor/ProjectHistoryVisualSettings.cs");
const react = read("src/components/localHistory/HistoryStorageSettings.tsx");
const individual = read("src/components/localHistory/HistoryBackupLocation.tsx");

function ordered(text, ...parts) {
  let position = 0;
  for (const part of parts) {
    const at = text.indexOf(part, position);
    assert.notEqual(at, -1, part);
    position = at + part.length;
  }
}

test("a selected folder is a parent of the trial root, never an arbitrary writable store", () => {
  const root = "LibManor-Trial-History";
  assert.ok(read("src-tauri/src/history_locations.rs").includes('FOLDER: &str = "' + root + '"'));
  assert.ok(view.includes('Path.Combine(parent, "' + root + '")'));
  ordered(view, 'new TextBox { Header = "親フォルダー"', "LocalImportPath(input.Text)", "HistoryRootUnder(parent)",
    "SameHistoryPath(root, current)", "input.TextChanged", "await PickImportPath(true)", "await dialog.ShowAsync()");
  assert.doesNotMatch(view + move, /\b(?:File|Directory|Process)\.|(?:MoveFile|DeleteFile)\(|\["(?:storePath|projectPath|historyRoot|newStorePath|oldStorePath)"\]\s*=/);
});

test("the library links to history settings and unavailable drives can be checked again", () => {
  ordered(read("native/LibManor/SettingsPage.cs"), '"history-location", "ライブラリ"', 'Screen.Settings, "unity-history"',
    "categories.Any(c => c.Name == route.Key)", "void Select(string category", "new(Screen.Settings, target?.Key ?? category)");
  ordered(history, "バックアップ先の変更・一括移動", 'Screen.Settings, "unity-history"');
  ordered(settings, 'info.Text("locationError")', "toggle.IsEnabled = committed", "読み直す");
  ordered(view, 'info.Rows("unavailableRoots")', "読み直す", "!offline.Any(path => SameHistoryPath(path, root))");
  ordered(read("native/LibManor/HistoryRecovery.cs"), 'status.Text("locationError")', 'reply.Rows("unreadableStores")');
  assert.ok(read("native/LibManor/LiveLibrary.cs").includes('if (job == "local-history-move") return;'));
  ordered(move, "Notice.IsOpen = false", "await dialog.ShowAsync()");
});

test("default changes are independent of the recording switch and optional moves", () => {
  for (const label of ["既定のバックアップ先", "既定の保存先を変更…", "標準に戻す", "既存の履歴をまとめて移動…"])
    assert.ok(react.includes(label) && view.includes(label), label);
  ordered(settings, 'info.Text("historyRoot")', "HistoryLocationSettings(info, Current, Read)", "if (!toggle.IsOn)");
  ordered(view, 'info.Text("standardRoot")', '["action"] = "settings"', 'latest.Flag("enabled") != enabled',
    'enabled ? latest.Rows("projects") : Array.Empty<JsonElement>()', "if (!CanMoveHistory(item)",
    'item.Flag("atDefault")', "SameHistoryPath(Path.GetDirectoryName(store)", "candidates.Add(new HistoryMove",
    "await MoveHistoryDialog", "finally { if (current()) await read()",
    'info.Text("defaultParent") != ""', 'new HistoryLocation(standard, "")', "if (enabled && !offline.Any", "new HistoryLocation(root, null)");
  assert.match(view, /"active" or "paused" && item\.Text\("storePath"\) != "" && item\.Text\("locationKey"\) != ""/);
});

test("bulk move is opt-in and a failed default change cannot start a move", () => {
  for (const label of ["既定のみ変更", "すべて選択", "選択を解除", "既存の履歴も移動しますか？", "この項目の後で停止", "履歴の移動結果"])
    assert.ok(react.includes(label) && move.includes(label), label);
  ordered(move, "new HashSet<HistoryMove>()", 'changing ? "既定のみ変更"', "changing || selected.Count > 0",
    "Unity を閉じてください", "検証し、保存先を切り替えてから元の履歴フォルダーを削除",
    "if (individual)", "selected.Add(item)", "IsChecked = false", "box.Checked", "box.Unchecked",
    "dialog.PrimaryButtonClick", "candidates.Where(selected.Contains)", "if (!changing && targets.Length == 0) return",
    "if (changing)", '["action"] = "setDefaultRoot"', '["parent"] = location.Parent', '["confirmed"] = true',
    'SameHistoryPath(saved.Text("historyRoot"), location.Root)', "throw new InvalidOperationException", "foreach (var item in targets)",
    '["action"] = "moveStore"');
  assert.doesNotMatch(move.slice(move.indexOf('["action"] = "setDefaultRoot"'), move.indexOf("foreach (var item in targets)")), /\["id"\]/);
});

test("each request uses the approved store identity and stop takes effect between items", () => {
  ordered(move, "dialog.Closing", "if (running) args.Cancel = true", "if (running || attempted", "running = attempted = true",
    "halt.Click", "stop = true", "foreach (var item in targets)", "if (stop || !current() || client.Host != host) break",
    "started++", "{started:N0} / {targets.Length:N0}", '["action"] = "moveStore"', '["id"] = item.Id',
    '["expectedLocation"] = item.Key', '["confirmed"] = true', 'if (location.Parent != null) request["parent"]',
    "await host.Send(request)", 'result.Text("newStorePath")', 'result.Text("oldStorePath")', "moved++",
    'result.Number("verifiedPoints")', 'result.Number("verifiedVisualBlobs")', 'result.Text("warning")',
    "catch (InvalidOperationException", "progress.Value = started", "targets.Length - started", "移動を開始していません");
  assert.doesNotMatch(move, /Task\.WhenAll|\.Cancel(?:History)?\(|Job\(/);
});

test("the per-project dialog previews both paths and blocks pending exports", () => {
  for (const label of ["保存先を変更…", "現在のバックアップ先", "移動後のバックアップ先", "この場所に移動"])
    assert.ok(individual.includes(label) && (album + move).includes(label), label);
  ordered(history, 'hasPendingExports = result.Rows("incompleteExports").Length > 0');
  ordered(album, 'page.LiveButton("保存先を変更…"', "MoveRestriction(status)", "move.IsEnabled", "await dialog.ShowAsync()",
    "!requestMove || !Current()", "await MoveProjectHistory(status)");
  ordered(view, "if (hasPendingExports)", "Task<bool> MoveProjectHistory", 'HistoryPath(info.Text("storePath"))',
    "ChooseHistoryLocation", 'info.Flag("atDefault")', 'info.Text("locationKey")', "await page.MoveHistoryDialog", "await Read()");
  ordered(move, "Path.Combine(location.Root, Path.GetFileName(item.Store))", "現在のバックアップ先", "移動後のバックアップ先", "dialog.PrimaryButtonClick");
});

test("first capture uses the same optional parent as the preview, even after an offline preview", () => {
  ordered(history, 'action is ("preview" or "start") && initialParent != null', 'args["parent"] = initialParent',
    'if (state != "none") initialParent = null', 'if (state == "none")', "InitialLocation(info)", 'Send("preview")',
    "Preview(preview, listening)", "SameHistoryPath(root, HistoryRootUnder(initialParent))", "issues.Count == 0", 'Job("start"');
  ordered(view, "private void InitialLocation", "バックアップ先を変更…", "await page.ChooseHistoryLocation",
    "if (Active && selected != null) initialParent = selected.Parent", "既定に戻す", "initialParent = null");
  assert.doesNotMatch(history, /setDefaultRoot|moveStore/);
});
