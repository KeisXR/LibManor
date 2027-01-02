import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const trial = read("native/LibManor/Trial.cs");
const reviewModel = read("native/LibManor/TrialCopyReview.cs");
const xaml = read("native/LibManor/MainPage.xaml");
const progress = read("native/LibManor/LiveLibrary.cs");
const rust = read("src-tauri/src/library_migration/storage/trial.rs");
const session = read("src-tauri/src/uno_host/startup.rs");

function ordered(text, ...parts) {
  let start = 0;
  for (const part of parts) {
    const i = text.indexOf(part, start);
    assert.ok(i >= 0, part);
    start = i + part.length;
  }
}

test("trial inspection is read-only and the handoff requires a distinct, enabled confirmation", () => {
  const inspect = trial.slice(trial.indexOf("void InspectTrial"), trial.indexOf("void CopyTrial"));
  ordered(inspect, "TrialWaiting(", "TrialCopyReview.Parse(await Host.Send(source.InspectRequest()), source)", "ShowTrialReview(review)",
    'ShowTrialChoices($"{source.Label} の確認　{TrialProblem(error)}")');
  assert.ok(!inspect.includes('"trialStart"'));
  ordered(xaml, 'x:Name="TrialInspect"', 'Click="InspectTrial"', 'x:Name="TrialReviewPanel"', 'x:Name="TrialRequired"',
    'x:Name="TrialAvailable"', 'x:Name="TrialBalance"', 'x:Name="TrialShortage"', '<StackPanel x:Name="TrialActions"', 'Click="LeaveTrialReview"',
    'x:Name="TrialRecheck"', 'Click="InspectTrial"', 'x:Name="TrialCopy"', 'Click="CopyTrial"', 'Visibility="Collapsed"');
  ordered(inspect, "review.Files - 1", "review.ImageBytes", "ShowTrialBytes(TrialRequired, review.Bytes)",
    "ShowTrialBytes(TrialAvailable, review.AvailableBytes)", "review.ShortfallBytes",
    "TrialShortage.IsOpen = !review.CanCopy", "TrialCopy.Visibility = If(review.CanCopy)");
  ordered(trial, "void ShowTrialChoices", "trialReview = null", "TrialOtherSources.IsExpanded = previous != TrialInspect",
    "previous.Focus", "VirtualKey.Escape", "ShowTrialChoices()");
});

test("the installed profile is selected explicitly and stays fixed through recheck, copy and confirmation", () => {
  ordered(xaml, 'x:Name="TrialInspect"', 'x:Name="TrialEmpty"', '<Expander x:Name="TrialOtherSources"',
    "トレイからも終了", 'x:Name="TrialLegacy"', 'Click="InspectTrial"', 'x:Name="TrialPreview"', 'Click="InspectTrial"', "</Expander>");
  ordered(trial, "button == TrialRecheck ? trialReview?.Source", "button == TrialInspect ? TrialCopySource.LibManor",
    "button == TrialLegacy ? TrialCopySource.Legacy", "button == TrialPreview ? TrialCopySource.Preview : null",
    "if (source == null) return", "TrialWaiting(", "Host.Send(source.InspectRequest())", "ShowTrialReview(review)",
    "TrialSource.Text", "review.Source.Label", "他の版のデータは取り込まれません", "コピー後は別の版に切り替えられません");
  ordered(reviewModel, '["op"] = "trialInspect", ["source"] = Key', "copied.Source.Label",
    'data.TryGetProperty("source", out var actual)', "actual.GetString() != source.Key", "data.EnumerateObject().Count() != 8",
    "new TrialCopyReview(source,", "CopyRequest()", "if (!CanCopy)", '["mode"] = "copy", ["source"] = Source.Key');
  ordered(trial, "var reviewed = copy ? trialReview : null", "TrialWaiting(", "reviewed != null ? reviewed.CopyRequest()",
    'new JsonObject { ["op"] = "trialStart", ["mode"] = "empty" }', "confirmedTrialCopy = reviewed",
    "reviewed.Source.Label} のコピー");
  ordered(session, "let previous = self.review.take()", "trial::selected_source(old, profile)?", "trial::review(old, root)?",
    'info["source"] = json!(profile)', 'Some("empty") if profile.is_none() => None', 'Some("copy")', "previous.ok_or");
});

test("the source preview shows aggregate counts without authorizing a copy or displaying prices", () => {
  ordered(reviewModel, '["includeCounts"] = true', "record RegistrationCounts", "購入履歴", "Unity プロジェクト", "除外中の商品");
  ordered(reviewModel, 'data.TryGetProperty("counts", out var counts)', "8 + (hasCounts ? 1 : 0)",
    "if (!hasCounts) return review;", "counts.EnumerateObject().Count() != 6", "registrations.Excluded > review.Products");
  ordered(session, 'if let Some(profile) = profile', 'req["includeCounts"] == true', 'info["counts"] = json!(counts)');
  ordered(xaml, 'x:Name="TrialSource"', 'x:Name="TrialRegistrations"', 'x:Name="TrialRegistrationCounts"', 'x:Name="TrialCopy"');
  ordered(trial, 'TrialRegistrationCounts.Text = review.Counts?.Summary ?? ""', "TrialRegistrations.Visibility = If(review.Counts != null)");
  assert.doesNotMatch(reviewModel.slice(reviewModel.indexOf("record RegistrationCounts"),reviewModel.indexOf("private const string InvalidReview")),
    /price|totalYen|orderId|filePath/i);
});

test("failure renegotiates the trial lease before presenting either setup option", () => {
  ordered(trial, "Task<bool> TrialReady", "if (retryWithNewHost)", "Host.StopAsync()", "Host.HelloAsync()",
    'hello.TryGetProperty("ready"', 'hello.Flag("recoveryOnly")', "if (existing.GetBoolean()) return true",
    "ShowTrialChoices(trialSetupProblem)");
  ordered(trial, "Task PrepareTrial", "trialReview is not { CanCopy: true }", "!copy && !await ConfirmLive(",
    '["op"] = "trialStart"', "TrialCopyReview.RequireReady(result)", "trialSetupProblem = reviewed == null ? TrialProblem(error)",
    "retryWithNewHost = true", "trialPreparing = false", "await LoadLibrary()");
  assert.equal(trial.match(/"trialStart"/g).length, 1); // Only the empty setup is constructed by the page.
  assert.equal(reviewModel.match(/"trialStart"/g).length, 1);
  ordered(progress, 'job == "trial"', '!trialPreparing || state != "running"', "TrialProgress.Value = current");
});

test("show the copy result once after load and defer the classification reminder until it closes", () => {
  ordered(trial, "var reviewed = copy ? trialReview : null", "TrialWaiting(", "TrialCopyReview.RequireReady(result)",
    "confirmedTrialCopy = reviewed", "catch (Exception error)", "retryWithNewHost = true", "await LoadLibrary()");
  ordered(read("native/LibManor/MainPage.xaml.cs"), "TrialReady()", "await client.LoadAsync()", "workspace.Update(state)",
    "ready = true", "ResumeSetup()", "ShowTrialOpening()", "startupRefreshPending = true");
  const opening = trial.slice(trial.indexOf("private bool ShowTrialOpening"), trial.indexOf("private async Task PrepareTrial"));
  ordered(opening, "trialSetupProblem != null", "OpeningMessage(confirmedTrialCopy, uncertain)", "confirmedTrialCopy = null",
    "trialSetupProblem = null", "if (message == null) return false", "if (uncertain)", "InfoBarSeverity.Warning",
    "Screen.Import", "else", "Screen.Projects", "PickLibraryFolder");
  assert.doesNotMatch(opening, /Host\.Send|trialStart|ShowTrialChoices/);
  ordered(read("native/LibManor/Notices.cs"), "void ResumeNotices()", "ResumeImportCheck()", "notices.Take(",
    "if (startupRefreshPending)", "startupRefreshPending = false", "OfferRefresh(onStartup: true)",
    "void ResetNotices()", "startupRefreshPending = false");
});

test("a confirmed copy links to saved assets in the loaded library without starting a transfer", () => {
  const opening = trial.slice(trial.indexOf("private bool ShowTrialOpening"), trial.indexOf("private async Task PrepareTrial"));
  ordered(trial, "TrialSource.Text", "Unity プロジェクトは元の場所を参照", "Unity で Import を確定", "TrialCopy.Visibility");
  ordered(opening, "bool copied = !uncertain && zipReceipt == null && confirmedTrialCopy is { CanCopy: true }",
    "confirmedTrialCopy = null", "if (uncertain)", "Screen.Import", "else",
    "if (copied && workspace.State.Items.Any(item => item.Saved))", 'new("保存済みのアセット"',
    'Navigate(new(Screen.Assets), () => workspace.ApplyFilters("", scope: AssetScope.Saved))',
    'new("プロジェクト一覧"', 'new("保存先を指定"',
    "ShowResultNotice(message, InfoBarSeverity.Success, actions.ToArray(), persist: copied)");
  assert.doesNotMatch(opening, /UnityImport\(|OpenProductFiles\(|projectScan|trialStart|Host\.Send/);
});

test("insufficient space invalidates the previous inspection and blocks staging", () => {
  ordered(session, "let previous = self.review.take()", "trial::present(root)?", "trial::review(old, root)?",
    '"availableBytes"', '"shortfallBytes"', '"canCopy"', "self.review = (shortfall == 0).then_some(review)",
    'Some("copy")', "previous.ok_or", "trial::create(root, source");
  ordered(rust, "fn create(", "expected.shortfall_bytes()", "Inventory::scan(old)", "free_space(new)? < data.bytes",
    "return Err(LOW_SPACE)", "let stage = staging()?", "snapshot(&source", "copy_images(", "fs::rename(stage.path(), new)");
});

test("a trial can continue from a confirmed folder only by choosing the unchanged edition's contents", () => {
  const files = read("native/LibManor/LiveFiles.cs");
  const unity = read("native/LibManor/UnityImport.cs");
  const prompt = files.slice(files.indexOf("Task<bool> ChooseUnityFolder"), files.indexOf("Task RecheckFile"));
  ordered(unity, "else if (IsTrial && edition != null", 'listing["checkFolder"] = true', "owner.Send(listing)",
    'data.Flag("needsFolder")', "remoteSource == null", "await ChooseUnityFolder(id, path, stamp)",
    'await Request("files", id)', "if (!edition.MatchesLocal(current, path, stamp))",
    'throw new InvalidOperationException("ファイルが変わりました。もう一度選択してください。")', "data = await owner.Send(listing);",
    "folderConfirmed = true;", "ProjectTransfer.SourceChanged(ex.Message)", "await RecheckFile(id, edition, origin, launch,",
    "return ImportNavigation.End;", 'folderConfirmed && data.Text("stamp") != stamp', "ProjectTransfer.DirectEntry",
    "if (entryName != null)", "if (folderConfirmed) direct = -1;", "bool canChooseEntry = direct < 0;",
    "await ConfirmUnityMaterial", "await PickUnityArchive", "if (chosen.Length == 0) return ImportNavigation.End;",
    "await InspectAndDeliver");
  ordered(prompt, "ProjectTransfer.LocalParent(path)", "input.Text = parent", "dialog.DefaultButton = ContentDialogButton.None",
    "dialog.IsPrimaryButtonEnabled = false", "input.TextChanged", "await dialog.ShowAsync()");
  ordered(prompt, "dialog.IsPrimaryButtonEnabled = false", "ContentDialogResult.Primary",
    "LocalImportPath(input.Text)", '["op"] = "folder"', '["confirmed"] = true', '["unitySource"]',
    '["id"] = id', '["path"] = path', '["stamp"] = stamp', "liveFolder = folder");
  assert.doesNotMatch(prompt, /"scan"|UnityImport\(|InspectAndDeliver\(|"deliver"/);
});

test("the project list and detail require the same trial library confirmation before scanning", () => {
  const projects = read("native/LibManor/LiveProjects.cs");
  const files = read("native/LibManor/LiveFiles.cs");
  const guard = projects.slice(projects.indexOf("async Task<bool> EnsureScanFolder"), projects.indexOf("async Task<bool> ChooseScanFolder"));
  const choose = projects.slice(projects.indexOf("async Task<bool> ChooseScanFolder"), projects.indexOf("private FrameworkElement ProjectContents"));
  const scan = projects.slice(projects.indexOf("async Task RefreshContents"), projects.indexOf("void DrawProducts"));
  ordered(guard, "if (!active()) return false", "!IsTrial || workspace.State.RemoteConfigured",
    "!workspace.State.Items.Concat(workspace.State.Worlds).Any(a => a.Saved)", 'await Request("status")',
    "if (!active()) return false", 'status.Text("folder") != "" || status.Text("remote") != ""',
    "return allowPrompt && await ChooseScanFolder(project, active)");
  ordered(choose, "a.Saved", "saved.Length == 1", "index < 0 || !active()", 'Request("files", item.Id)',
    "if (!active()) return false", "ProjectTransfer.Sources", "files.Length == 1", "selected < 0 || !active()",
    'ChooseUnityFolder(item.Id, file.Text("path"), file.Text("stamp"), active)');
  ordered(scan, "if (!await EnsureScanFolder(project, force == true, Active))", "if (!Active()) return",
    "保存先を指定して照合", "return;", "if (!Active()) return", '["op"] = "projectScan"', '["id"] = project.Id');
  ordered(files, "Task<bool> ChooseUnityFolder", "この保存先で照合", "ContentDialogResult.Primary",
    "projectScanActive == null || projectScanActive()", '["confirmed"] = true', '["unitySource"]');
  assert.doesNotMatch(guard + choose, /"projectScan"/);
  assert.doesNotMatch(guard + choose + scan, /"remoteFiles"|"scan"|"projectOpen"|"launch"|UnityImport\(|InspectAndDeliver\(/);
});

test("a cancelled or detached project row cannot scan an unconfigured folder or announce zero installed", () => {
  const projects = read("native/LibManor/LiveProjects.cs");
  const row = projects.slice(projects.indexOf("async Task Rescan()"), projects.indexOf("async Task LinkAvatar()"));
  ordered(row, '!Detected() || project.State != "ok"', "IsLoaded && route.Kind == Screen.Projects && Detected()",
    "if (!await EnsureScanFolder(project, true, Active) || !Active()) return;",
    '["op"] = "projectScan"', '["id"] = project.Id', '["force"] = true', "if (!Detected()) return;",
    "scan.Apply(project, data)", "if (!Active()) return;", "project.InstalledCount is long count", "InfoBarSeverity.Success");
  assert.equal(row.match(/"projectScan"/g)?.length, 1);
  assert.doesNotMatch(row, /"projectOpen"|"launch"|UnityImport\(|InspectAndDeliver\(/);
});

test("simulated capacity is restricted to a Debug smoke profile and never increases real free space", () => {
  ordered(rust, "#[cfg(debug_assertions)]", "fn capped_free_space(", '".test-free-bytes"', "source_file(&path)?",
    "measured.min(", "fn free_space(", "#[cfg(debug_assertions)]", "isolated_root(true)", "Some(new)",
    '".uno-host.lock"', "capped_free_space(parent, available(parent)?)");
  assert.ok(!session.includes(".test-free-bytes"));
});
