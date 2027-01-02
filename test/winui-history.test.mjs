// WinUI view contracts. Rust and the isolated host tests cover the actual
// storage boundary. These tests check what can be requested from each tab.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("native/LibManor/ProjectHistory.cs");
const compare = read("native/LibManor/ProjectHistoryCompare.cs");
const trial = read("native/LibManor/ProjectHistoryTrial.cs");
const restore = read("native/LibManor/ProjectHistoryRestore.cs");
const automatic = read("native/LibManor/ProjectHistoryAutomatic.cs");
const settings = read("native/LibManor/ProjectHistorySettings.cs");
const settingsPage = read("native/LibManor/SettingsPage.cs");
const react = read("src/components/LocalHistoryTimeline.tsx");

function ordered(text, ...parts) {
  let at = 0;
  for (const part of parts) {
    const next = text.indexOf(part, at);
    assert.notEqual(next, -1, part);
    at = next + part.length;
  }
}

test("the existing tab remains read-only and comparisons cannot fall back to the other store", () => {
  assert.match(page, /"通常版の履歴", "試用版の履歴"/);
  assert.match(page, /trialHistoryProject == project.Id/);
  const regular = page.slice(page.indexOf("private FrameworkElement StandardHistory"));
  assert.match(regular, /"projectHistory"/);
  assert.doesNotMatch(regular + compare, /historyWork|\.CancelHistory\(|"export"|"protect"|"capture"/);
  ordered(trial, '["trialHistory"] = true', '!reply.Flag("trialHistory")', 'timeline.Text("revision")', 'trialHistory: true');
  ordered(compare, '["trialHistory"] = trialHistory', 'info.Flag("trialHistory") != trialHistory', "HistoryChanges(content, data)");
});

test("history lists expand one comparison in place and defer the file list until requested", () => {
  ordered(react, 'setDiffId(expanded ? "" : pt.pointId)', '変更点を閉じる', '<HistoryChanges');
  ordered(page, 'expansion.Attach(row, point', 'loaded.ToArray(), inline: details', 'entries.Children.Add(row)');
  ordered(trial, 'ticket != revision || inline is { IsLoaded: false }', 'trialHistory: true', 'inline: inline, trial: this',
    'expansion.Attach(row, point', 'Compare(point, candidates, working, details)', 'entries.Children.Add(row)');
  ordered(compare, 'row.Children.Remove(current)', 'close?.Invoke()', 'if (collapse) return',
    'Label("変更点を閉じる")', 'current != details || !row.IsLoaded', 'await load(details)',
    'current != details || !row.IsLoaded', 'row.UpdateLayout()', 'row.StartBringIntoView');
  ordered(compare, 'ticket == revision && client == owner', 'inline.Unloaded', 'await Load()', 'return;',
    'new ContentDialog', 'SavedDetails($"ファイルの詳細', 'files.Expanding', 'details.Children.Count == 0',
    '!files.IsLoaded || !files.IsExpanded', 'files.StartBringIntoView', 'Math.Min(275, files.ActualHeight)');
});

test("only trial comparisons enrich file totals with highlights from both saved versions", () => {
  const summary = read("native/LibManor/ProjectHistorySummary.cs");
  ordered(react, "reply.highlights", "Unity 6 へ移行", "移行前の履歴を保護", "reply.products", "highlights.slice(0, 5)");
  ordered(compare, "HistoryChanges(content, data)", "if (trialHistory && trial != null)", "await trial.ShowSummary(");
  ordered(summary, 'Send("summary"', '["revision"] = snapshot', '["from"] = from', '["to"] = to',
    'if (!Current()) return;', '!info.Flag("trialHistory")', 'info.Text("revision") != snapshot',
    'info.Number("from") != from', 'info.Number("to") != to', 'info.Flag("backups") != working',
    'Unity 6 へ移行', '移行前の履歴を保護', 'await Protect(before)', 'info.Rows("products")',
    'product.Flag("linked")', 'page.OpenProduct(id)', 'lines.Take(5)', 'ファイルの比較結果を表示');
  assert.doesNotMatch(summary, /\["(?:storePath|pointId|projectPath)"\] =|content.Children.Clear/);
});

test("initial recording shows the same scope, space and blockers as the React preview", () => {
  for (const field of ["targetFolders", "excludedItems", "estimatedBytes", "estimatedFiles",
    "destinationFreeBytes", "unityRunning", "projectSyncConflict", "unexpandedLfsError"]) {
    assert.ok(react.includes("initPreview." + field), field);
    assert.ok(trial.includes('"' + field + '"'), field);
  }
  ordered(trial, 'Send("status")', 'Flag("supported")', "if (!enabled)", 'Send("preview")', "Preview(preview, listening)");
  ordered(trial, 'ConfirmTrialHistory(enabled, root)', 'Send("enable"', '["confirmed"] = true');
  ordered(trial, 'ConfirmLive("最初の履歴', "await Capture(true, automatic)", "issues.Count == 0", 'Job("start"', '["confirmed"] = true', 'Job("capture")');
  assert.match(trial, /Guid\.NewGuid\(\)\.ToString\("N"\)[\s\S]*args\["jobKey"\] = key[\s\S]*host\.CancelHistory\(key\)/);
  assert.doesNotMatch(trial + restore + automatic + settings, /\["(?:storePath|historyRoot|projectPath|trackingId)"\]\s*=/);
});

test("Unity settings show the trial root and targets, require confirmation and open the right project tab", () => {
  assert.ok(read("src/components/LocalHistorySettings.tsx").includes("改変履歴を使う"));
  assert.match(settingsPage, /if \(IsTrial\)\s+yield return new\("unity-history", "Unity", "改変履歴を使う"/);
  assert.match(settingsPage, /"unity-history"\) return HistorySettings/);
  ordered(settingsPage, "await EditorSettings()", "RefreshHistorySettings?.Invoke()");
  ordered(settings, "RefreshHistorySettings += Reload", "RefreshHistorySettings -= Reload");
  ordered(settings, "ConfirmTrialHistory(bool", "自動記録が再開", "ConfirmLive(enabled",
    '["op"] = "historyWork", ["action"] = "settings"', 'info.Flag("supported")',
    'info.Text("historyRoot")', 'info.Rows("projects")', 'targets.Length', "OpenTrialHistory(id)");
  ordered(settings, 'committed = info.Flag("enabled")', "toggle.Toggled", "toggle.IsOn == committed",
    "toggle.IsOn = committed", "ConfirmTrialHistory(enabled, root)", "!Current()",
    '["action"] = "enable"', '["enabled"] = enabled', '["confirmed"] = true', "finally { await Read(); }");
  assert.doesNotMatch(settings, /\["id"\]\s*=|Send\("automatic"|Job\("start"/);
  ordered(settings, "view.Project = projectId", "view.Tab = Section.History", "ProjectPages.SelectHistory(owner, id)",
    "trialHistoryProject = id", "OpenProject(id)");
  assert.match(trial, /Screen.Settings, "unity-history"/);
});

test("automatic recording is opt-in, project scoped and separate from manual capture and pause", () => {
  ordered(trial, 'args["id"] = project.Id', 'args["action"] = action', 'info.Flag("unityListening")',
    'info.Text("lastError")', 'info.Flag("automatic")', 'SetAutomatic(!automatic, paused, listening)');
  ordered(trial, "bool automatic = false", '["手動で記録", "自動で記録"], 0', "automatic = choice == 1",
    'ConfirmLive("最初の履歴', "await Capture(true, automatic)", 'Job("start"',
    '["automatic"] = automatic', ': await Job("capture")');
  ordered(automatic, "SetAutomatic(bool enabled", "if (paused)", "ConfirmLive(label", 'Send("automatic"',
    '["enabled"] = enabled', '["confirmed"] = true');
  assert.doesNotMatch(trial.slice(trial.indexOf("private async Task Read"), trial.indexOf("private static string Lines")),
    /await (?:Send\("(?:automatic|enable|start|capture)"|SetAutomatic\()/);
  for (const word of ["Unity の終了時", "次の LibManor 起動時", "Unity 拡張から導入", "一覧から直接 Unity へ渡す操作は対象外"])
    assert.ok(automatic.includes(word), word);
  ordered(trial, "このプロジェクトの自動記録も再開", 'Send(pause ? "pause" : "resumeRecording"', '["confirmed"] = true');
});

test("unresolved Unity imports recover only the recorded pre-import generation and never retry automatically", () => {
  for (const view of [react, automatic]) ordered(view, "パッケージ導入の完了を確認できませんでした", "導入前の時点を別フォルダへ救出…", "確認済みにする");
  ordered(trial, 'info.Rows("alerts")', 'Send("points"', "ShowImportAlerts(alerts, pending, points)");
  ordered(automatic, 'entry.Text("importId")', 'entry.Text("beforePointId")',
    'before != "" && p.Text("pointId") == before', 'saved.Text("reason") == "before_import"', 'saved.Text("status") != "missing"',
    "Restore(saved)", "restore.IsEnabled = available", "Acknowledge(id, label)",
    'ConfirmLive("導入結果を確認済み', 'Send("ack"', '["importId"] = id', '["confirmed"] = true');
  assert.doesNotMatch(automatic, /Send\("(?:capture|start|export)"|LaunchUnity|[rR]etryImport/);
});

test("working backups use both kinds of older baselines and can be promoted only after confirmation", () => {
  for (const view of [react, trial]) ordered(view, "別フォルダへ復元…", "履歴に残す", "変更点を見る");
  ordered(trial, 'point.Text("reason") != "working_backup"', 'point.Text("status") == "missing"',
    'ConfirmLive("作業中のバックアップ', 'Send("promote"', '["pointId"] = point.Text("pointId")',
    '["confirmed"] = true', "backups = false");
  ordered(trial, '["backups"] = working', '["trialHistory"] = true', 'if (working) points = points.Where',
    'p.Number("generation") < point.Number("generation")', '|| p.Text("reason") == "working_backup"',
    'working, point, points, trialHistory: true');
  ordered(trial, 'regular = all.Where(p => p.Text("reason") != "working_backup")',
    'working = all.Where(p => p.Text("reason") == "working_backup")',
    "backups ? working : regular, backups ? all : regular", 'LibraryPages.Choices("試用版の履歴の種類"',
    "promote.IsEnabled = restore.IsEnabled", "Compare(point, candidates, working, details)", "if (!working)", "Protect(point)");
});

test("the trial timeline retains the React restore, changes and protection order", () => {
  ordered(react, "別フォルダへ復元…", "変更点を見る", "保護解除");
  ordered(trial.slice(trial.indexOf("private void PointRows")), "別フォルダへ復元…", "expansion.Attach", "保護解除");
  ordered(trial, 'ConfirmLive(label', 'Send("protect"', '["pointId"] = point.Text("pointId")', '["protected"] = protect', '["confirmed"] = true');
  assert.match(trial, /Send\("points", new JsonObject \{ \["verify"\] = verify \}\)/);
  assert.match(trial, /restore.IsEnabled = point.Text\("status"\) != "missing"/);
});

test("restoration requires an explicit plan, protects incomplete exports and never writes from C#", () => {
  ordered(restore, 'Send("plan"', 'plan.Text("pointId") != point.Text("pointId")',
    'plan.Text("exportId") == ""', 'missing == 0', 'required > free',
    'dialog.IsPrimaryButtonEnabled = allowed', 'answer != ContentDialogResult.Primary || !allowed',
    'Job("export"', '["pointId"] = plan.Text("pointId")', '["exportId"] = plan.Text("exportId")',
    '["destination"] = destination', '["confirmed"] = true');
  for (const field of ["workspaceDiffAvailable", "workspaceDiff", "dependencyStatus", "workspaceDependencyStatus", "excludedItems"])
    assert.ok(restore.includes('"' + field + '"'), field);
  ordered(trial, 'Rows("incompleteExports")', 'Action("復元を再開…"', 'Resume(pending)');
  ordered(restore, 'string destination = pending.Text("destination")', 'ConfirmLive("中断した復元',
    'Job("resume"', '["exportId"] = pending.Text("exportId")', '["destination"] = destination', '["confirmed"] = true');
  ordered(trial, 'Resume(pending)', 'Action("取り消す…", () => Discard(pending))', 'discard.IsEnabled = resume.IsEnabled');
  ordered(restore, 'Task Discard(', 'string destination = pending.Text("destination")', 'ConfirmLive("中断した復元を取り消しますか？"',
    '{destination}', '作業データを破棄', '元のプロジェクトと保存した履歴は残ります', 'Send("cancelExport"',
    '["exportId"] = pending.Text("exportId")', '["destination"] = destination', '["confirmed"] = true');
  assert.doesNotMatch(trial + restore + automatic + settings, /Directory\.(?:Create|Move|Delete)|File\.(?:Write|Copy|Delete|Move)/);
});

test("the point menu verifies only the selected generation and leaves its position intact", () => {
  ordered(trial, "bool Current() => Active && ticket == revision && row.IsLoaded", "async Task Verify()",
    'Send("describe"', '["pointId"] = point.Text("pointId")', "if (!Current()) return",
    'updated.Text("pointId") != point.Text("pointId")', 'updated.Number("generation") != point.Number("generation")',
    'updated.Text("contentId") != point.Text("contentId")', "all[source] = points[index] = point = updated",
    'bool available = point.Text("status") != "missing"', 'restore.IsEnabled = available', 'promote.IsEnabled = available',
    'Add("この時点を検証", Verify, false)', 'options.Flyout = row.ContextFlyout = Menu()');
});

test("missing restored packages stay visible independently and only the host can retry a receipt", () => {
  ordered(restore, 'Send("restoreTargets")', 'if (!Active || revision != ticket) return', 'reply.Rows("targets")',
    'Lines(target, "missingPackages"', 'target.Text("blockedReason")', 'target.Flag("registrationFailed")',
    'target.Text("editorVersion") != ""', 'Action("復元先を再登録…"', 'ConfirmLive("復元先を再登録しますか？"',
    'Send("retryRegistration", new JsonObject { ["exportId"] = target.Text("exportId"), ["confirmed"] = true })');
});
