import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const list = read("FileActionList");
const live = read("LiveFiles");
const line = live.slice(live.indexOf("private StackPanel LiveFileLine("), live.indexOf("private static (string Hint, string Label, Route Destination)"));

test("file review keeps the existing per-edition Unity button beside the name and out of the wrapping strip", () => {
  assert.match(live, /LiveFileLine\(id, title, file, config, null, Choose, origin, PickUnity, launch,[^]*?registerUnity: filter.UnityButtons.Add/);
  assert.match(line, /AutomationProperties.SetName\(button, edition \+ "　" \+ caption\)/);
  assert.match(line, /registerUnity != null && caption == "Unityで開く"[^]*?unityAction = button;\s*registerUnity\(button\);\s*}\s*else actions.Children.Add\(button\)/);
  assert.match(line, /stamp != "" && file.Flag\("canUnityOpen"\)\)\s*AddAction\("Unityで開く"/);
  assert.match(line, /ProjectTransfer.IsRemoteSource\(file\)[^]*?AddAction\("Unityで開く"/);
  assert.match(line, /InspectorLine\(facts, unityAction\)[^]*?line.Children.Add\(actions\)/);
});

test("narrow file rows wrap between edition and save status and keep each size with its unit", () => {
  const inspector = read("Inspector");
  const format = inspector.split("private static string FormatSize(long bytes)")[1].split("};")[0];
  assert.deepEqual(Array.from(format.matchAll(/\}\\u00A0([KMG]?B)"/g), match => match[1]), ["GB", "MB", "KB", "B"]);
  assert.match(inspector, /FileStatusText\(string status, long\? bytes\) =>\s*bytes is long size \? status \+ "\\u2002" \+ FormatSize\(size\) : status/);
  assert.match(inspector, /Fact\(FileStatusText\(file.Status, file.Bytes\), file.Status == "保存済み"\)/);
  assert.match(inspector, /TextBlock InspectorNote\(string text\)[^]*?TextWrapping = TextWrapping.Wrap/);
  const meta = line.split("var meta = new CommandStrip")[1].split("var actions =")[0];
  assert.match(meta, /meta.Children.Add\(InspectorNote\(value\)\)[^]*?Fact\(file.Text\("variation"\)\)/);
  assert.match(meta, /UnitySourceChoice.VerifiedBytes\(file\) \?\? \(bytes is > 0 \? bytes : null\);\s*var availability = InspectorNote\(FileStatusText\(status, size\)\);\s*meta.Children.Add\(availability\)/);
  assert.doesNotMatch(meta, /TextTrimming|MaxLines|NoWrap/);
});

test("inline file download progress follows one registered edition, leaving dialog returns and missing-file setup intact", () => {
  const react = readFileSync(new URL("../src/pages/AvatarDetailPage.tsx", import.meta.url), "utf8");
  assert.match(react, /status \? downloadDetail\(status\)[^]*?disabled=\{running\}[^]*?receive\(file\)/);
  assert.match(line, /DownloadIdentity.From\(id, file\)[^]*?registerUnity != null && pickUnity == null && returnToDownloads == null &&\s*identity.Resolve\(new\[\] \{ file \}, out _\) == DownloadMatch.Available/);
  assert.match(line, /WatchFileDownload\(availability, identity, edition, canDownload \? CreateAction\("ダウンロード"\) : null,[^]*?else if \(canDownload\)[^]*?returnToDownloads: returnToDownloads[^]*?if \(!canDownload\)[^]*?DownloadDestination\(requirement\)/);
  const watch = line.split("private void WatchFileDownload(")[1];
  assert.match(watch, /downloads.Find\(entry => entry.Target == target\)[^]*?owner != client[^]*?shown = Current\(\)[^]*?entry.Warning[^]*?entry.DisplayStatus\(ExtensionEnabled\)[^]*?_ => idle/);
  assert.match(watch, /DownloadOutcome.Moving[^]*?順番待ち[^]*?ダウンロード中[^]*?配布情報を確認[^]*?再試行[^]*?receive.IsEnabled = !active/);
  assert.match(watch, /if \(Equals\(receive.Content, caption\)\) return;[^]*?AutomationProperties.SetName\(receive, edition[^]*?ToolTipService.SetToolTip\(receive, edition/);
  assert.match(watch, /availability.Loaded[^]*?CardDownloadsChanged -= Update;\s*CardDownloadsChanged \+= Update;\s*Update\(\);[^]*?availability.Unloaded[^]*?CardDownloadsChanged -= Update/);
  assert.doesNotMatch(watch, /Host.Send|BeginDownload|entry\.File ==|\.Children\.Clear|DownloadOutcome.Done/);
});

test("retry from an inline file checks the displayed attempt and goes through the existing recovery checks", () => {
  const watch = line.split("private void WatchFileDownload(")[1];
  assert.match(watch, /receive.Click \+=[^]*?busy \|\| !receive.IsLoaded \|\| owner != client \|\| downloads.Any\(entry => entry.Succeeded == null\)[^]*?!ReferenceEquals\(shown, Current\(\)\)[^]*?shown is \{ Succeeded: false \} failed[^]*?RecoverDownload\(failed, fromHistory: false\)/);
  assert.match(read("DownloadRecovery"), /Task RecoverDownload\([^]*?entry.Target.Resolve\(rows[^]*?AlreadySaved\(entry, file\)[^]*?HasStagedDownload\(entry.Id[^]*?DownloadSetup.Check[^]*?await DownloadSelectedFile\(/);
});

test("arrows move between the rendered Unity actions only, never submitting a file or interrupting IME", () => {
  const keys = list.slice(list.indexOf("panel.PreviewKeyDown"), list.indexOf("private void AddFileActionList"));
  assert.match(list, /BindFileKeys\(panel, query, input, state.UnityButtons, \(\) => moreFiles\)/);
  assert.match(keys, /query.Visibility != Visibility.Visible \|\| input.Composing \|\| query.Text != input.Text/);
  assert.match(keys, /Down\(VirtualKey.Menu\) \|\| Down\(VirtualKey.Shift\)/);
  assert.match(keys, /MultiKey\(\)[^]*?VirtualKey.F[^]*?query.SelectAll\(\)/);
  assert.match(keys, /VirtualKey.Escape && query.Text.Length > 0[^]*?query.Text = ""/);
  assert.match(keys, /VirtualKey.Down\) e.Handled = FocusNext\(0\)/);
  assert.match(keys, /if \(index < 0\) return;[^]*?next < 0\) e.Handled = query.Focus[^]*?else e.Handled = FocusNext\(next\)/);
  assert.doesNotMatch(keys, /VirtualKey.Enter|SetScope\(|Click\(|UnityImport\(/);
  assert.match(list, /state.UnityButtons.Clear\(\);\s*results.Children.Clear\(\);[^]*?AppendBatch\(results, selected/);
});

test("the preview and Files tab navigate current single or multiple product rows, including after remote updates", () => {
  const draw = read("Inspector").split("private void DrawFiles(")[1].split("private static string FormatSize")[0];
  assert.match(draw, /var live = single != null && owner != null/);
  assert.match(draw, /var multiple = client.Host != null && selected.Length > 1;[^]*?var fileList = new StackPanel[^]*?if \(live \|\| multiple\) BindFileKeys\(fileList, filter, input, unityButtons, \(\) => moreFiles\)/);
  assert.match(draw, /fileList.Children.Add\(filter\)[^]*?fileList.Children.Add\(result\);\s*host.Children.Add\(fileList\)/);
  assert.doesNotMatch(draw, /host.PreviewKeyDown|BindFileKeys\(host,/);
  assert.match(draw, /void Apply\([^]*?unityButtons.Clear\(\);\s*result.Children.Clear\(\)/);
  assert.match(draw, /AppendBatch\(result, matches, file => LiveFileLine\(single.Id[^]*?revision == panelRevision && client.Host == owner[^]*?origin: project\?\.Narrow\(file.Text\("file"\)\), registerUnity: unityButtons.Add/);
  assert.match(line, /unityAction == null \? facts : pickUnity == null\s*\? LibraryPages.Band\(facts, unityAction, 252\) : InspectorLine\(facts, unityAction\)/);
});

test("Down extends only the active distribution batch without activating an import or crossing into folders", () => {
  const navigation = list.split("bool FocusNext(int index)")[1].split("private void AddFileActionList")[0];
  assert.match(navigation, /index < unityButtons.Count\) return unityButtons\[index\]\.Focus[^]*?Button.IsLoaded: true[^]*?batch.Append\(\);\s*panel.UpdateLayout\(\)/);
  assert.match(navigation, /!ReferenceEquals\(moreFiles\?\.Invoke\(\), batch\) \|\| input.Composing \|\| query.Text != input.Text[^]*?unityButtons\[index\]\.Focus[^]*?batch.Button.Focus/);
  assert.match(navigation, /Button.FocusState: not FocusState.Unfocused[^]*?VirtualKey.Down\) e.Handled = FocusNext\(unityButtons.Count\)/);
  assert.equal(navigation.match(/batch\.Append\(\)/g).length, 1);
  assert.doesNotMatch(navigation, /while\s*\(|\.Click\b|UnityImport\(|OpenRemoteFile\(|LiveWork\(|Host\.Send/);
  assert.match(list, /moreFiles = null;\s*state.UnityButtons.Clear\(\);[^]*?moreFiles = AppendBatch\(results, selected/);
  assert.doesNotMatch(list, /moreFiles = AppendBatch\(results, places/);
  const inspector = read("Inspector");
  assert.match(inspector, /moreFiles = null;\s*unityButtons.Clear\(\);[^]*?moreFiles = AppendBatch\(result, matches, file => LiveFileLine/);
  assert.match(inspector, /if \(at < 0\) return;[^]*?Math.Max\(40, initialCount\)[^]*?more.Click \+= [^]*?new MoreRows\(more, Append\)/);
});

test("the 42-row smoke list uses the real file filter and inert actions at rows 40 and 42", () => {
  const source = readFileSync(new URL("../native/tests/TransferSamples.cs", import.meta.url), "utf8");
  const sample = source.split("private async Task FileKeySample()")[1].split("private void TransferSamples(")[0];
  assert.match(sample, /Range\(1, 42\)[^]*?canUnityOpen = i is 40 or 42[^]*?AddFileActionList\(panel, files[^]*?button.GotFocus[^]*?state.UnityButtons.Add\(button\)/);
  assert.doesNotMatch(sample, /\.Click\b|UnityImport\(|LiveFileLine\(|Host\.Send/);
});

test("multi-selection explains the local scope when a remote is configured, without probing each product", () => {
  const draw = read("Inspector").split("private void DrawFiles(")[1].split("private static string FormatSize")[0];
  assert.match(draw, /var multiple = client.Host != null && selected.Length > 1/);
  assert.match(draw, /if \(multiple && workspace.State.RemoteConfigured\)\s*fileList.Children.Add\(InspectorNote\("「Unity 対応」「未取得」は手元の保存状況.*リモート.*1件/);
  assert.match(draw, /if \(live && checkedFiles == null\) _ = Load\(\)/);
  assert.doesNotMatch(draw.split("if (multiple)")[1].split("else if (checkedFiles")[0], /FileChoices\(|Request\(|TrackRemoteItem\(/);
});
