// Source contracts for a view that must also work without a live library.
// Filesystem, database and cancellation behaviour belong to host integration tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("native/LibManor/HistoryRecovery.cs");
const rescue = read("native/LibManor/HistoryRecoveryExport.cs");
const react = read("src/components/LocalHistoryRecovery.tsx");

function ordered(source, ...items) {
  let offset = 0;
  for (const item of items) {
    const next = source.indexOf(item, offset);
    assert.notEqual(next, -1, item);
    offset = next + item.length;
  }
}

test("opening an unlisted history rechecks the selection before showing points or export controls", () => {
  const overview = read("native/LibManor/HistoryOverview.cs");
  ordered(overview, 'if (!active()) return;', '"historyRecovery", ["action"] = "stores"',
    'if (!active()) return;', 'HistoryStoreTarget.Outside', 'Rescue(target)', 'reply.Rows("unreadableStores")');
  ordered(overview, 'if (!Current() || InRecovery) return;', '!InRecovery && ticket == generation',
    'HistoryRows(state.Projects, info)', 'await ReadOutside(info.Rows("projects"), Active)');
  ordered(page, 'added ?? await Send("stores")', 'target?.Resolve(options) ?? options[0]',
    'if (current.ValueKind != JsonValueKind.Object)', 'selected = default;', 'rescue.Visibility = Visibility.Collapsed',
    'DrawChoices(options)', 'return;', 'await SelectStore(options, current)');
});

test("recovery uses the supplied host without depending on database-backed screens", () => {
  const source = page + rescue;
  assert.match(page, /HistoryRecovery\(DesktopHost recoveryHost, Action back, HistoryStoreTarget\? target\)/);
  ordered(page, "root.IsLoaded && DesktopHost.IsTrial", "root.Loaded", 'args["op"] = "historyRecovery"',
    'action is not ("status" or "stores" or "addRoot")', 'args["storeId"] = StoreId', "await recoveryHost.Send(args)");
  assert.doesNotMatch(source, /\b(?:client|workspace|LiveWork|LiveMessage|Host|LibraryClient|Process|File|Directory)\b/);
  assert.doesNotMatch(source, /\["(?:historyRoot|projectPath|projectId|id)"\]\s*=|historyWork|projectHistory|retryRegistration/);
  // Only a confirmed rescue source may send a path. Point and export actions still use storeId.
  assert.equal(source.match(/\["storePath"\]\s*=/g)?.length, 1);
  assert.match(page, /Send\("addRoot", new JsonObject \{ \["storePath"\] = path, \["confirmed"\] = true \}\)/);
  ordered(page, 'Send("status")', 'Flag("supported")', 'Text("dbError")', 'Text("registryError")',
    'Send("stores")', 'Rows("stores")', 'Rows("unreadableStores")', "await SelectStore");
});

test("a manual rescue source and a verified backup candidate use the same session-only approval", () => {
  for (const source of [page, react]) ordered(source, "履歴フォルダを指定…", "一覧を更新");
  ordered(page, "actions.Children.Add(locate)", "actions.Children.Add(refresh)", "locate.Click",
    "await page.PickImportPath(true)", "&& Active) await AddRoot(path)");
  ordered(page, '"stores" or "addRoot" => "local-history-recovery-stores"', "Task AddRoot(string folder)",
    "var path = LocalImportPath(folder)", "{path}", "アプリを閉じるまで", "記録設定は変更せず", "自動記録も開始しません",
    'if (!await Confirm(', '"一覧に追加")) return;', 'await Send("addRoot"', "await LoadStores(reply, path)");
  ordered(page, 'status.Text("locationError")', 'status.Rows("recoveryCandidates")', "保存先の候補",
    'Work("救出用の一覧に追加…"', "() => AddRoot(path)", "Paragraph(path, 13)",
    'added ?? await Send("stores")', "if (options.Length == 0)", 'reply.Text("addedRoot")',
    "SamePath(picked, addedRoot)", 'Path.GetDirectoryName(s.Text("storePath"))',
    'SamePath(s.Text("storePath"), picked)', "current = match", "await SelectStore");
  assert.equal(page.match(/Send\("addRoot"/g)?.length, 1);
});

test("store changes clear the previous destination and verify both kinds of points", () => {
  for (const label of ["保存済み履歴ストア", "全時点を検証", "この時点を検証", "別フォルダへの復元を計画", "中断中の復元"]) {
    assert.ok(page.includes(label) && react.includes(label), label);
  }
  ordered(page, 'store.Text("storeId") != StoreId', 'destination.Text = ""', "selected = store", "await LoadPoints(false)",
    "timeline.Children.Clear()", 'Send("points", new JsonObject { ["verify"] = verify }', 'SamePath(selected.Text("storePath"), data.Text("storePath"))',
    'Rows("points")', 'Rows("incompleteExports")', "LoadPoints(true)", '"working_backup"', "作業中のバックアップ");
  ordered(page, 'plan.IsEnabled = id != "" && point.Text("status") != "missing"', 'Send("describe"',
    'result.Text("pointId") != id', 'result.Number("generation") != points[index].Number("generation")',
    "points[index] = result", "Draw()");
});

test("origin protection and a lost source are mutually exclusive and opt in", () => {
  for (const label of ["元のプロジェクトを指定して保護", "この新規パスだけ許可"]) {
    assert.ok(react.includes(label) && rescue.includes(label), label);
  }
  ordered(rescue, "page.Prompt(title, scroll, accept, true)", "ContentDialogResult.Primary && Active && allowed",
    "ConfirmInput(bool limited)", "LocalImportPath(destination.Text)", "page.PickImportPath(true)", "LocalImportPath(source)",
    "if (!await Confirm(", 'limited ? new JsonObject { ["rescueOnly"] = path } : new JsonObject { ["source"] = path }',
    'input["confirmed"] = true', 'await Send("confirmInput", input)', "await LoadStores()");
});

test("one confirmation binds the store, generation, space check and exact destination to one export", () => {
  ordered(rescue, "Plan(JsonElement point)", "string target = LocalImportPath(destination.Text)", 'Send("plan"',
    '["pointId"] = id', '["destination"] = target', 'plan.Text("exportId")', '"destinationFreeBytes"',
    'SamePath(selected.Text("storePath"), plan.Text("storePath"))', 'plan.Text("pointId") != id', '!SamePath(target, path)',
    '"requiredBytes"', '"missingCount"', 'Confirm("復元計画を確認"', "missing == 0 && !(required > free)",
    "StoreId != store", "!SamePath(LocalImportPath(destination.Text), path)", 'await Export("export", export, path, id)');
  ordered(rescue, "Task Export(", '["exportId"] = export', '["destination"] = path', '["jobKey"] = key', '["confirmed"] = true',
    'if (pointId != null) args["pointId"] = pointId', "Send(action, args)", 'SamePath(result.Text("destination"), path)');
});

test("resume and discard show the recorded destination, not the editable new destination", () => {
  const pending = rescue.slice(rescue.indexOf("private void Pending"), rescue.indexOf("private async Task Export"));
  assert.doesNotMatch(pending, /destination\.Text|PickDestination/);
  ordered(pending, 'output.Text("destination")', 'output.Text("exportId")', 'Confirm("中断した復元を再開しますか？"',
    "{path}", 'Export("resume", export, LocalImportPath(path))', 'Confirm("中断中の復元を取り消しますか？"', "{path}",
    "作業データを破棄", 'Send("cancelExport"', '["exportId"] = export', '["destination"] = LocalImportPath(path)',
    '["confirmed"] = true', "await LoadPoints(false)");
});

test("jobs reject reentry, detach progress and pause only the active request after confirmation", () => {
  ordered(page, "if (!Active || page.recoveryBusy) return", "page.recoveryBusy = true",
    "controls.IsEnabled = leave.IsEnabled = locate.IsEnabled = refresh.IsEnabled = false", "await task()", "finally",
    "page.recoveryBusy = false", "controls.IsEnabled = leave.IsEnabled = locate.IsEnabled = refresh.IsEnabled = true");
  ordered(page, "if (job != expected", "if (!listening || !Active)", "{current:N0} / {total:N0}",
    "recoveryHost.Progress += Report", "await recoveryHost.Send(args)", "finally", "listening = false", "recoveryHost.Progress -= Report");
  ordered(rescue, 'Guid.NewGuid().ToString("N")', '["jobKey"] = key', 'new Flyout()', "中断する", "stop.Flyout = prompt",
    "var request = Send(action, args)", "pause.Click", "request.IsCompleted || !stop.IsEnabled", "stop.IsEnabled = false",
    "recoveryHost.CancelHistory(key)", "await request", "catch", "await LoadPoints(false)", "finally", "stop.Flyout = null");
  assert.doesNotMatch(rescue, /recoveryHost\.Cancel\(\)/);
});
