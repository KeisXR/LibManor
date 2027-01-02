// WinUI interaction contracts. The Rust review tests exercise the engine
// against a disposable project. These checks do not open a sync session.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const ui = read("native/LibManor/ProjectSyncResolution.cs");
const react = kind => read("src/components/projectSync/ProjectSync" + kind + ".tsx");
const conflict = ui.slice(ui.indexOf("private static StackPanel ConflictSide"), ui.indexOf("private async Task ShowSyncRecovery"));
const recovery = ui.slice(ui.indexOf("private async Task ShowSyncRecovery"), ui.indexOf("private static string NameCandidateLabel"));
const names = ui.slice(ui.indexOf("private static string NameCandidateLabel"));

function ordered(source, ...steps) {
  let cursor = 0;
  for (const step of steps) {
    const index = source.indexOf(step, cursor);
    assert.notEqual(index, -1, step);
    cursor = index + step.length;
  }
}

test("a sync notice re-reads its project before opening the existing review and returns to the highlighted row", () => {
  const status = read("native/LibManor/ProjectSyncStatus.cs");
  const review = read("native/LibManor/ProjectSyncReview.cs");
  const route = status.slice(status.indexOf("private Task ShowProjectSyncNotice"), status.indexOf("var rows = snapshot"));
  ordered(route, "targetIndex is long index", 'await SyncWork("status", selected)', "focus.TryFocus(session, statuses",
    "focus = null", "else if (review)", "await ShowSyncConflict(ReviewTarget(null, session, statuses[0]), fromNotice: true)", "continue;");
  assert.doesNotMatch(route, /\.Apply\(|"launch"|"start"|"stop"|\.Text\("name"\)/);
  ordered(conflict, 'target.Read("conflictView")', 'if (fromNotice && view.Text("phase") != "paused-conflict") return;',
    "await dialog.ShowAsync()", "if (!await ConfirmResolution(", 'target.Apply("conflictApply"');
  assert.match(status, /highlighted: focus != null && i == 0/);
  ordered(review, "if (highlighted)", "通知の対象", 'SettingsBrush("LibManorIndicator")');
});

test("the three reviews have the 2.x choices and no direct write or implicit accept", () => {
  for (const [panel, kind, labels] of [
    [conflict, "Conflict", ["競合の解決", "すべてこのPCを採用", "すべて相手を採用", "この内容で確定"]],
    [recovery, "Recover", ["同期をやり直す", "この状態を記録する"]],
    [names, "NameRepair", ["名前の重複を直す", "まとめられない理由", "名前をそろえるもの", "この内容でまとめる"]],
  ]) {
    const reference = react(kind);
    for (const label of labels) assert.ok(panel.includes(label) && reference.includes(label), label);
    assert.equal(panel.match(/await target\.Apply\(/g)?.length, 1);
    ordered(panel, "await target.Read(", "await dialog.ShowAsync()", "await target.Apply(");
  }
  assert.doesNotMatch(ui, /Host\.Send|\b(?:File|Directory|Process)\.|\["(?:fingerprint|head|projectPath|revision|confirmed)"\]/);
  assert.match(ui, /DefaultButton = ContentDialogButton.None/);
  ordered(ui, "new ScrollViewer", "HorizontalScrollMode = ScrollMode.Disabled", "content.Children.Add(scroll)", "content.Children.Add(footer)");
  assert.match(ui, /ConfirmLive\(title, new ScrollViewer/);
  assert.doesNotMatch(ui, /MaxLines|TextTrimming/);
});

test("conflict cards compare both PCs but only ask about two-sided changes", () => {
  for (const field of ["host", "kind", "size", "lfs", "mtime", "committed_at", "commit", "default_take"])
    assert.ok(conflict.includes('"' + field + '"'), field);
  ordered(conflict, 'files.Where(f => f.Flag("conflict"))', 'view.Text("phase") == "paused-conflict"',
    'view.Number("conflict_count")', "conflicts.Length - choices.Count", "active && left == 0",
    "foreach (string path in conflicts) choices[path] = take", "foreach (var row in visible)",
    "AppendBatch(body, files", 'ConflictSide(file, "local"', 'ConflictSide(file, "remote"', 'if (file.Flag("conflict"))',
    "choices.GetValueOrDefault(path) == take", "AutomationProperties.SetName(radio, ResolutionLabel(path)",
    "radio.Checked", "choices[path] = take", 'file.Text("default_take")');
  ordered(conflict, "ContentDialogResult.Primary", "foreach (string path in conflicts)", 'take is not ("local" or "remote")',
    '["path"] = path, ["take"] = take', "退避ブランチ", "取得・復元・送信", "if (!await ConfirmResolution(",
    'target.Apply("conflictApply", view.Text("review")', '["choices"] = picked');
});

test("a push alone is not success and a failed review is consumed before retrying", () => {
  assert.match(ui, /!line\.StartsWith\("unity:", StringComparison.Ordinal\)/);
  ordered(conflict, 'report.Flag("pushed")', 'phase == "synced"', "true);", "return;",
    'sent || phase == "pending-push"', "messages.Prepend", "false);", "return;",
    "適用は完了していません", 'await target.Read("conflictView")', 'branch != fresh.Text("branch")',
    "JsonElement.DeepEquals", "choices.Clear()", "view = fresh");
});

test("recovery rechecks an open editor and confirms recording the full change count", () => {
  ordered(recovery, "while (true)", 'target.Read("recoverView")', 'view.Flag("open_unsynced")',
    'view.Flag("unity_open")', 'ResolutionLines(view, "changes")', 'view.Number("more_changes")',
    "changes.Length + more", 'open ? "読み直す" : "同期をやり直す"', "if (pending && !open)",
    "await dialog.ShowAsync()", "!pending || result == ContentDialogResult.None", "if (open) continue",
    "record = result == ContentDialogResult.Secondary", "if (record && !await ConfirmResolution(",
    "{count:N0} 件", "サーバーへ送ります", 'target.Apply("recoverOpen", view.Text("review")',
    '["choice"] = record ? "record" : "retry"', 'phase == "open-unsynced"', "continue;", 'report.Flag("committed")');
});

test("repair distinguishes equivalent spellings and preserves the selected path byte for byte", () => {
  for (const field of ["NFC", "NFD", "same_content", "modified", "in_head", "size", "guid_source", "guid", "note", "notes"])
    assert.ok(names.includes('"' + field + '"'), field);
  ordered(names, 'candidate.Text("path")', "ResolutionLabel(path)", '!candidate.Flag("on_disk")',
    'candidate.Text("alias_of") != ""', "continue;", "new RadioButton", "AutomationProperties.SetName",
    "choices[id] = path", 'plan = await target.Read("nameRepairView")', "StringComparer.Ordinal",
    'ResolutionLines(plan, "blocking")', 'groups.Where(g => g.Flag("needs_choice"))',
    "blocking.Length == 0", "groups.Length + renames.Length > 0 && left == 0", "new Expander",
    "ContentDialogResult.Primary", "foreach (var group in required)",
    'c.Flag("on_disk") && c.Text("alias_of") == "" && c.Text("path") == take',
    '["id"] = id, ["take"] = take', ".git", "次の同期で送ります", "if (!await ConfirmResolution(",
    'target.Apply("nameRepairApply", plan.Text("review")', '["choices"] = selected',
    'outcome == "nothing"', 'outcome == "repaired"', "まだ同じ名前に見えるもの", 'outcome == "refused"',
    'report.Text("reason")', "choices.Clear()", 'await target.Read("nameRepairView")');
  assert.doesNotMatch(names, /\.Normalize\(|StringComparer\.OrdinalIgnoreCase/);
});
