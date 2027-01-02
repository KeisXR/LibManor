import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const trial = read("Trial.cs");
const changes = read("TrialSourceChanges.cs");
const panel = read("MainPage.xaml").split('x:Name="TrialChangesPanel"')[1].split('x:Name="TrialProgress"')[0];

function ordered(text, ...parts) {
  let start = 0;
  for (const part of parts) {
    const index = text.indexOf(part, start);
    assert.ok(index >= 0, part);
    start = index + part.length;
  }
}

test("check the original library before loading an existing trial, outside creation and history recovery", () => {
  ordered(read("MainPage.xaml.cs"), "TrialReady()", "await client.LoadAsync()", "ready = true", "ShowTrialOpening()");
  ordered(trial, "Task<bool> TrialReady()", "deferTrialSourceOnce = false", "Host.HelloAsync()",
    'hello.Flag("recoveryOnly")', "return false", "existingTrialFound = true",
    "!deferred && confirmedTrialCopy == null && !createdEmptyForSetup && trialSetupProblem == null",
    "!await CheckTrialSourceOnStartup()", "else if (existingTrialFound)", "throw new InvalidOperationException",
    "ShowTrialChoices(trialSetupProblem)");
  ordered(changes, '["op"] = "trialSourceStatus"', "Task<bool> CheckTrialSourceOnStartup()",
    "await ReadTrialSource()", 'State: "changed"', "ShowTrialChanges(status)", "return false",
    'status == null || status.State is "missing" or "unavailable"', "trialSourceNotice =", "return true");
  assert.doesNotMatch(changes, /trialStart|trialInspect|ShowTrialChoices|CopyRequest|PrepareTrial/);
});

test("only explicit continuation acknowledges the displayed change and a failed write cannot be replayed", () => {
  ordered(panel, "TrialChangesSummary", "TrialChangesNote", "TrialDeferChanges", "TrialRecheckChanges",
    "TrialAcceptChanges", "試用版のデータで続ける");
  assert.equal(panel.match(/Click="DecideTrialChanges"/g).length, 3);
  ordered(trial, "void TrialWaiting(", "trialSourceReview = null", "TrialChangesPanel.Visibility = Visibility.Collapsed");
  ordered(changes, "TrialAcceptChanges.Visibility = If(review != null)", "TrialRecheckChanges.Focus",
    "void DecideTrialChanges", "TrialChangesPanel.Visibility != Visibility.Visible",
    "button == TrialAcceptChanges && trialSourceReview is { } review", "TrialWaiting(",
    "!await AcknowledgeTrialSource(review)", "ShowTrialChanges(null)", "return;",
    "button == TrialDeferChanges", "deferTrialSourceOnce = true", "button != TrialRecheckChanges", "await LoadLibrary()");
  assert.equal(changes.match(/Host\.Send\(review\.AcknowledgeRequest\(\)\)/g).length, 1);
  assert.doesNotMatch(changes, /reviewId|\.GetRawText\(|error\.Message/);
});

test("warnings and settings share a fresh manual review, including retry, dismissal and uncertain replies", () => {
  ordered(trial, "bool ShowTrialOpening()", "OfferTrialSourceRecheck(trialSourceNotice)", "return true");
  ordered(read("SettingsPage.cs"), 'Command("trial-source"', "CheckTrialSourceManually");
  ordered(changes, "void OfferTrialSourceRecheck", "InfoBarSeverity.Warning", 'new("再確認"', "CheckTrialSourceManually",
    "Task CheckTrialSourceManually()", "notices.Remove(trialSourceNotice)", "while (true)", "await ReadTrialSource()",
    "OfferTrialSourceRecheck(status?.Message ?? SourceCheckFailed)", 'status.State != "changed"', "LiveMessage(status.Message)",
    'dialog.CloseButtonText = "後で確認"', 'dialog.SecondaryButtonText = "再確認"', "await dialog.ShowAsync()",
    "answer == ContentDialogResult.Secondary) continue", "answer != ContentDialogResult.Primary)",
    "OfferTrialSourceRecheck(SourceDeferred)", "else if (!await AcknowledgeTrialSource(status))", "OfferTrialSourceRecheck(SourceAckFailed)");
});

test("the reviewed copy source is compared on request and a fresh change review is required afterwards", () => {
  const model = read("TrialCopyReview.cs");
  assert.match(model, /TrialCopySource ChangedSource => State == "changed" && source != null\s*\? source : throw/);
  const compare = changes.split("Task CompareChangedSource(")[1].split("void DecideTrialChanges")[0];
  ordered(compare, "var source = review.ChangedSource", "TrialComparison.Parse(await owner.Send(TrialComparison.Request(source)), source)",
    "ComparisonTable(counts.Current, counts.Selected, source.Label)", "owner != client.Host", "await dialog.ShowAsync()");
  assert.doesNotMatch(compare, /Acknowledge|trialStart|TrialCopySource\.|\.Key|\.GetRawText/);
  ordered(changes, "trialCompareChanges.Click += DecideTrialChanges", "trialCompareChanges.Visibility = If(review != null)",
    "button == trialCompareChanges && trialSourceReview is { } compare", "TrialWaiting(", "await CompareChangedSource(compare)",
    "finally { busy = false; }", "await LoadLibrary()");
  ordered(changes, "while (true)", "await ReadTrialSource()", "CompareSourceLabel(status)",
    "compareRequested = true; dialog.Hide()", "await dialog.ShowAsync()", "if (compareRequested)",
    "await CompareChangedSource(status)", "client.Host != owner", "continue;", "await AcknowledgeTrialSource(status)");
});
