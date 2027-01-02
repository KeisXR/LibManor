import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const flow = read("UnityImport");
const picker = read("UnityBundledPicker");

test("a bundle lookup scopes the filtered inspection, without granting launch authority", () => {
  assert.match(flow, /!useAssociation && target != null && importPath.Length == 0[^]*?command\["librarySource"\] == null && command\["unlinked"\] == null[^]*?await CheckBundledPackages/);
  assert.match(picker, /request\["op"\] = "packageCheck"[^]*?request.Remove\("direct"\)[^]*?AwaitUnityPreparation\(owner, owner.Send\(request\)/);
  assert.match(picker, /if \(owners.Count == 0 && !NeedsDependencyReview\(response, packages != null\)\) return \(null, null, null\)[^]*?await ChooseBundledPackages[^]*?original.Keep\(choice.Selected\)[^]*?kept.Command\["projectId"\] = project/);
  assert.doesNotMatch(picker, /"launch"|BeginReview|\.Deliver\(|Process\.Start/);
  assert.match(flow, /command = kept.Command;[^]*?setPackages = kept.Packages;[^]*?fileReview = kept.FileReview;[^]*?count = kept.Labels.Length;[^]*?allowDirect = false;[^]*?command\["direct"\] = false;[^]*?channel = owner.BeginReview\(\);[^]*?channel.Send\(command\)/);
  assert.match(flow, /launch.CheckReview\(review\);[^]*?review.Text\("destinationProjectId"\) != command\["projectId"\][^]*?throw new InvalidOperationException/);
});

test("without bundles, only checked missing dependencies or an installed single product interrupt preparation", () => {
  assert.match(picker, /NeedsDependencyReview\(JsonElement response, bool set\) =>\s*response.TryGetProperty\("dependencies", out var check\) && check.Flag\("checked"\) &&\s*\(check.Rows\("missing"\).Length > 0 \|\| !set && check.Flag\("installed"\)\);/);
  assert.match(picker, /bool hasBundles = owners.Count > 0;[^]*?Prompt\(hasBundles \? "検査するパッケージを選択" : "Unity に渡す前に"[^]*?if \(!hasBundles\) dialog.CloseButtonText = "中止"/);
  assert.match(picker, /if \(hasBundles\)\s*\{[^]*?options.Children.Add\(PackageOption\(i\)\);\s*list.Children.Add\(options\);\s*\}/);
  assert.match(picker, /new SetReviewSelection\(original.Packages, selected\)[^]*?AppendDependencies\(list, dependencies, id => \{ product = id; dialog.Hide\(\); \}, reviewing: true, selection: setSelection\)/);
  assert.match(picker, /if \(product != null\)[^]*?OpenProduct\(product\);\s*return \(ImportNavigation.End, \[\]\);[^]*?ImportNavigation.Back[^]*?result != ContentDialogResult.Primary/);
  assert.match(picker, /if \(choice.Navigation != null\) return \(choice.Navigation, null, null\);/);
  assert.match(flow, /if \(check.Navigation is \{ \} exit\) return exit;[^]*?allowDirect = false;[^]*?owner.BeginReview\(\)/);
});

test("the offline dependency sample can open a product but cannot inspect or deliver", () => {
  const samples = readFileSync(new URL("../native/tests/TransferSamples.cs", import.meta.url), "utf8");
  const sample = samples.split("private async Task DependencyReviewSample()")[1].split("private async Task BundledSelectionSample()")[0];
  assert.match(sample, /"kind":"product"[^]*?"bundled":\[\][^]*?ChooseBundledPackages\(original, \[\], check/);
  assert.doesNotMatch(sample, /Host\.|\.Send\(|BeginReview|InspectAndDeliver|\.Deliver\(/);
});

test("file reselection bypasses the target picker without committing precheck exclusions", () => {
  assert.match(read("UnityArchiveSelection"), /OfferFileShortcut => HasFilePicker && HasTargetPicker/);
  const dialog = picker.slice(picker.indexOf("int[] Selected)> ChooseBundledPackages("));
  assert.match(dialog, /original\.FileReview\?\.OfferFileShortcut == true[^]*?Content = "ファイルを選び直す"[^]*?reselect = true;\s*dialog\.IsPrimaryButtonEnabled = false;\s*dialog\.Hide\(\);[^]*?footer = InspectorLine\(summary, files\)/);
  assert.match(dialog, /await dialog\.ShowAsync\(\);[^]*?if \(reselect\) return \(ImportNavigation\.ReselectFiles, \[\]\);[^]*?ContentDialogResult\.Secondary\) return \(ImportNavigation\.Back, \[\]\)/);
  assert.match(picker, /if \(choice\.Navigation != null\) return \(choice\.Navigation, null, null\);\s*var kept = original\.Keep\(choice\.Selected\)/);
  assert.match(flow, /if \(check\.Navigation is \{ \} exit\) return exit;[^]*?keepArchive\?\.Invoke\(paths\)/);
  assert.match(flow, /if \(result == ImportNavigation\.ReselectFiles\)\s*\{\s*if \(canChooseEntry\) continue;\s*if \(canChooseSource\) return ImportNavigation\.Back;/);
});

test("the offline ZIP sample distinguishes file reselection from Back before and after review", () => {
  const samples = readFileSync(new URL("../native/tests/TransferSamples.cs", import.meta.url), "utf8");
  assert.match(samples, /検査前にファイルを選び直す見本（送信なし）[^]*?FileDestinationSample\(false, reviewFiles: true, precheck: true\)/);
  const sample = samples.split("private async Task FileDestinationSample(")[1].split("private async Task SetSelectionSample(")[0];
  assert.match(sample, /if \(!targetOnly\)\s*chosen = await PickUnityArchive\([^]*?chosen, false, false, filter[^]*?targetOnly = false;[^]*?await UnityTarget\(launch, Discover/);
  assert.match(sample, /await ChooseBundledPackages[^]*?before\.Navigation == ImportNavigation\.ReselectFiles\) continue;[^]*?before\.Navigation == ImportNavigation\.Back\) \{ targetOnly = true; continue; \}[^]*?original\.Keep\(before\.Selected\)[^]*?chosen = UnityPrecheck\.RestoreArchiveChoices[^]*?await ChooseInspectedPackages[^]*?choice\.Navigation == ImportNavigation\.ReselectFiles\) continue;/);
  assert.doesNotMatch(sample, /Host\.|\.Send\(|BeginReview|InspectAndDeliver|\.Deliver\(/);
});

test("bundles start unchecked and choosing one cannot enable a stopped or high-risk package", () => {
  const review = read("PackageReview");
  assert.match(picker, /Select\(i => !owners.ContainsKey\(i\)\)[^]*?IsPrimaryButtonEnabled = count > 0/);
  assert.match(picker, /owners.TryGetValue\(choice.Selected\[i\], out var name\)\) included.Add\(i, name\)/);
  assert.match(review, /includedBundles.TryGetValue\(index, out var priorOwner\) && bundled.GetValueOrDefault\(index\) == priorOwner/);
  assert.match(review, /ProjectTransfer.InitiallyChecked\(item\) &&\s*\(!bundled.ContainsKey\(i\) \|\| ExplicitlyIncluded\(i\)\)/);
  assert.match(read("ProjectTransfer"), /InitiallyChecked\(JsonElement item\) => CanSend\(item\) && item.Text\("level"\) != "high"/);
});
