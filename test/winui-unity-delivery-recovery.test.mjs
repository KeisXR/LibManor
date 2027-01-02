import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const flow = read("native/LibManor/UnityImport.cs");
const transfer = read("native/LibManor/ProjectTransfer.cs");
const navigate = flow.slice(flow.indexOf("private AssetSet? InterruptedSet("), flow.indexOf("private async void OpenDeliveryReceipt("));
const history = flow.slice(flow.indexOf("private async void OpenDeliveryReceipt("), flow.indexOf("private static void AddReceiptRows("));
const scan = flow.slice(flow.indexOf("private async Task CheckImported("), flow.indexOf("private sealed record TransferItem"));

test("one receipt opens without a picker and multiple sends expose the package before the long editor name", () => {
  assert.match(history, /entries\.Length == 1\) Show\(entries\[0\]\);\s*else if \(entries\.Length > 1\)/);
  assert.match(history, /entry.HistoryLabel\(projectId != null\)[^]*?AutomationProperties.SetName\(option, label\)[^]*?ToolTipService.SetToolTip\(option, label\)/);
  assert.match(history, /current = receipt;[^]*?scroll.ChangeView\(null, 0, null, true\)[^]*?details.Children.Clear\(\)/);
});

test("a project can check its last attempted delivery again after the notification closes", () => {
  const project = read("native/LibManor/LiveProjects.cs");
  const held = project.slice(project.indexOf("void ShowDeferred("), project.indexOf("void DrawProducts("));
  assert.match(flow, /recentDeliveries.Record\(receipt\);[^]*?MarkProjectDeliveryPending\(project\)/);
  assert.match(held, /LatestAttempt\(project.Id\)[^]*?receipt.Target != null[^]*?"Import 後に照合" : "送信せずに照合"[^]*?ReferenceEquals\(receipt, recentDeliveries.LatestAttempt\(project.Id\)\)[^]*?RecheckDelivery\(source, receipt\)/);
  assert.match(project, /OpenDeliveryReceipt\(projectId: project.Id\)[^]*?ActionItem\(options, "このプロジェクトへの送信履歴", ProjectHistory\)/);
  assert.match(history, /recentDeliveries.Snapshot\(\) : recentDeliveries.ForProject\(projectId\)/);
  assert.doesNotMatch(held + history, /Host.Send|\.Deliver\(|"launch"|InspectAndDeliver/);
});

test("only an interrupted set with known unsent packages can return to its live set, without replaying a command", () => {
  assert.match(read("src/assetSetImport.ts"), /stoppedBatchMessage[^]*?やり直す場合は導入済みの項目を確認してください/);
  assert.match(flow, /InterruptedSetId = scan == null && !finished && stopped\?\.Unconfirmed != true &&\s*command\["op"\]\?\.GetValue<string>\(\) == "inspectSet" \? command\["setId"\]/);
  assert.match(transfer, /internal string\? InterruptedSetId \{ get; init; \}/);
  assert.match(navigate, /Unconfirmed: null, Unsent.Length: > 0, Association: false[^]*?workspace.State.Sets.FirstOrDefault\(set => set.Id == id && !set.ReadOnly\)/);
  assert.match(navigate, /導入状況を確認して残りだけを選び直してください[^]*?route != new Route\(Screen.Set, set.Id\)/);
  assert.match(navigate, /!IsLoaded \|\| owner != client[^]*?InterruptedSet\(receipt\) is \{ \} set\) OpenSet\(set.Id\)/);
  assert.doesNotMatch(navigate + history + scan, /"launch"|Host.Send|\.Deliver\(|OpenSetUnity\(|InspectAndDeliver|UnitySetImport\(/);
});

test("history and scan dialogs offer independent navigation only after dismissal, leaving retries explicit", () => {
  assert.match(history, /current = receipt;[^]*?dialog.SecondaryButtonText = AddInterruptedSetGuide\(details, receipt\) \? "セットを開く" : "";[^]*?Show\(entries\[chooser.SelectedIndex\]\)/);
  assert.match(history, /action = await dialog.ShowAsync\(\);[^]*?finally \{ busy = false; ResumeNotices\(\); \}[^]*?current == null \|\| busy \|\| client != owner[^]*?Primary\) RecheckDelivery\(owner, current\);\s*else if \(action == ContentDialogResult.Secondary\) ReturnToInterruptedSet\(owner, current\)/);
  assert.match(scan, /PrimaryButtonText = AddInterruptedSetGuide\(body, receipt\)[^]*?SecondaryButtonText = "調べ直す"[^]*?await dialog.ShowAsync\(\);[^]*?client != owner\) return;[^]*?Primary\) ReturnToInterruptedSet\(owner, receipt\);\s*if \(action != ContentDialogResult.Secondary\) return;/);
});

test("late results and failed scans cannot reattach the prior library's retry after a switch", () => {
  assert.match(scan, /var owner = client;[^]*?await scan\(\);[^]*?catch \(InvalidOperationException error\)\s*\{\s*if \(!IsLoaded \|\| client != owner\) return;[^]*?OfferImportCheck\("照合をやり直す", scan, receipt, products\);[^]*?if \(!IsLoaded \|\| client != owner\) return;\s*var state = ProjectScan.Read\(data\)/);
  assert.match(read("native/LibManor/Notices.cs"), /ResetNotices\(\)[^]*?recentDeliveries.Clear\(\)/);
});

test("the interrupted set sample only constructs a receipt for disposable project and set fixtures", () => {
  const samples = read("native/tests/TransferSamples.cs");
  const project = samples.slice(samples.indexOf("private void ProjectTransferSample("), samples.indexOf("private DownloadEntry? InterruptedCape("));
  assert.match(read("native/LibManor/LibManor.csproj"), /<ItemGroup Condition="'\$\(LibManorTrialSmoke\)' == 'true' and '\$\(LibManorTrial\)' == 'true'">[^]*?TransferSamples\.cs/);
  assert.match(samples, /^#if LIBMANOR_TRIAL_SMOKE\b[^]*#endif\s*$/);
  assert.match(project, /DesktopHost.TrialDirectory[^]*?project.ProjectFolder, expected[^]*?s.Name == "星降る夜の撮影"[^]*?s.FilesFor\(null, "999220011"\).Contains\("Cape_Colors.zip"\)/);
  assert.match(project, /セットの途中中断見本（送信なし）[^]*?busy \|\| !hold\(\) \|\| !workspace.State.Sets.Contains\(source\)[^]*?command\["setId"\] = source.Id;[^]*?ShowDeliveryResult\(command, project.Id,[^]*?\[0, 1\],[^]*?1, null\)/);
  assert.doesNotMatch(project, /Host.Send|\.Deliver\(|InspectAndDeliver|OpenSetUnity|ProjectScan\.Read|"launch"/);
});
