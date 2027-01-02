import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name, import.meta.url), "utf8");
const trial = read("Trial.cs");
const inspect = trial.slice(trial.indexOf("void InspectTrialZip"), trial.indexOf("void RestoreTrialZip"));
const restore = trial.slice(trial.indexOf("void RestoreTrialZip"), trial.indexOf("bool ShowTrialOpening"));

test("choosing a transfer archive stops at review and gives Back the initial focus", () => {
  assert.match(read("MainPage.xaml"), /Click="InspectTrialZip"[\s\S]*?x:Name="TrialZipReview" Visibility="Collapsed"[\s\S]*?Click="LeaveTrialReview"[\s\S]*?Click="RestoreTrialZip"/);
  assert.match(inspect, /PickTrialTransferZip\(\)[\s\S]*?InspectRequest\(path\)[\s\S]*?TrialTransferReview.Parse[\s\S]*?TrialZipSummary.Text = zipReview.Summary[\s\S]*?TrialZipBack.Focus/);
  assert.doesNotMatch(inspect, /RestoreRequest|PrepareTrial|LoadLibrary/);
  assert.match(trial, /void ShowTrialChoices[\s\S]*?ClearZipReview\(\);[\s\S]*?TrialChoices.Visibility = Visibility.Visible/);
});

test("restore consumes a visible review and only reopens after a lost reply", () => {
  assert.match(restore, /busy \|\| ready \|\| !IsTrial \|\| InRecovery \|\| TrialZipReview.Visibility != Visibility.Visible[\s\S]*?zipReview is not \{ \} reviewed/);
  assert.match(restore, /reviewed.RestoreRequest\(\)[\s\S]*?RequireReady\(result\)[\s\S]*?zipReceipt = reviewed.Summary[\s\S]*?catch[\s\S]*?retryWithNewHost = true[\s\S]*?await LoadLibrary\(\)/);
  assert.doesNotMatch(restore, /ShowTrialChoices|trialStart|InspectRequest/);
  assert.match(trial, /TrialWaiting\(string message\)\s*\{\s*ClearZipReview\(\);/);
  assert.match(trial, /Host.CancelTransfer\(zipTransferId\)/);
});
