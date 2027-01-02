import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/UnityOpenDialog.tsx");
const review = read("native/LibManor/PackageReview.cs");
const display = read("native/LibManor/InspectionDisplay.cs");

test("single-file and set inspection start on cancel without changing Enter or later Import prompts", () => {
  assert.match(react, /data-initial-focus.*onClick=\{onClose\}>\s*中止/);
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(flow, /InspectAndDeliver\(new JsonObject \{ \["op"\] = "inspectSet"[^]*?setPackages: selection.Summarize/);
  assert.match(flow, /await ChooseInspectedPackages\(review, count,[^]*?canBack, setPackages, useAssociation/);
  const focus = review.slice(review.indexOf("private static void FocusReviewCancel("), review.indexOf("private async Task<ContentDialogResult> ShowReviewDialog("));
  assert.match(focus, /dialog.Content is not FrameworkElement body[^]*?VisualTreeHelper.GetParent\(body\)[^]*?"DialogSpace"[^]*?"CommandSpace"[^]*?"CloseButton"/);
  assert.match(focus, /IsEnabled: true, Visibility: Visibility.Visible, IsTabStop: true[^]*?cancel.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(focus, /PrimaryButton|SecondaryButton|DefaultButton|TryEnqueue|Hide\(|\.Click/);
  const prompt = review.slice(review.indexOf("private async Task<ContentDialogResult> ShowReviewDialog("), review.indexOf("private sealed record SetReviewSelection"));
  assert.match(prompt, /DefaultButton = ContentDialogButton.None/);
  assert.doesNotMatch(prompt, /FocusReviewCancel|\.Opened/);
  assert.match(review, /CloseButtonText = "中止";[^]*?CloseButtonText = "閉じる";\s*return [^]*?dialog.Opened \+= .*FocusReviewCancel\(sender\);\s*var result = await ShowReviewDialog\(dialog, until\)/);
});

test("each package choice exposes its outcome, risk, coverage and Windows scan", () => {
  for (const label of ["渡せません", "要確認", "追加確認なし", "高リスク", "未確認の部分あり"]) {
    assert.ok(react.includes(label) && display.includes(label), label);
  }
  assert.match(react, /aria-describedby=.*unity-inspect-status-/);
  assert.match(review, /IsEnabled = ProjectTransfer\.CanSend\(item\)/);
  assert.match(review, /check\.IsEnabled \? InspectionDisplay\.Outcome\(item\) : "渡せません"/);
  assert.match(review, /CardBadge\(outcome\)[\s\S]*InspectorLine\(check, badge\)/);
  assert.match(review, /RiskAndCoverage\(item\)[\s\S]*ProjectTransfer\.Antivirus[\s\S]*SetHelpText\(check, .*{outcome}.*{risk}.*{antivirus}/);
  assert.match(display, /Verdict\(JsonElement report\) => Outcome\(report\) .*RiskAndCoverage\(report\)/);
});

test("review counts stay outside the scrolling findings, including when every package is blocked", () => {
  assert.match(review, /ScrollViewer .*Content = panel, IsTabStop = true/);
  assert.match(review, /SetName\(details, "検査の詳細"\)/);
  assert.match(review, /body.Children.Add\(details\)[\s\S]*SetLiveSetting\(summary, AutomationLiveSetting.Polite\)[\s\S]*footer = summary;[\s\S]*footer = InspectorLine\(summary, files\);[\s\S]*Grid.SetRow\(footer, 1\);\s*body.Children.Add\(footer\)/);
  assert.doesNotMatch(review, /panel.Children.Add\(summary\)/);
  assert.match(review, /summary.Text = .*selected.Length.*expected[\s\S]*停止 .*stopped.*要確認 .*needsReview/);
  assert.match(review, /RefreshChecks\(\);\s*if \(!reports.Any\(ProjectTransfer.CanSend\)[\s\S]*dialog.PrimaryButtonText = ""/);
});

test("multi-package action shows the current count even when confirmation is needed", () => {
  assert.match(react, /packages.length > 1 && selectedIndices.length > 0 .*selectedIndices.length} 件/);
  assert.match(review, /check.Click [\s\S]*chosen\[i\] = check.IsChecked == true && ProjectTransfer.CanSend\(item\);\s*RefreshChecks\(\)/);
  assert.match(review, /dialog.IsPrimaryButtonEnabled = ProjectTransfer.CanConfirm\(review, expected, selected\)/);
  assert.match(review, /selected.Any\(i => reports\[i\].Text\("action"\) == "review"\)/);
  assert.match(review, /if \(useAssociation\).*関連付けで開く[\s\S]*expected > 1 && selected.Length > 0[\s\S]*confirm \? "確認して渡す"[\s\S]*dialog.PrimaryButtonText = .*{action} {selected.Length:N0} 件/);
  assert.match(review, /dialog.CloseButtonText = "中止"/);
});
