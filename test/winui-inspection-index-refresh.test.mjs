import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const files = read("FileInspection");

test("inspection and project notifications are independent even in the same host message", () => {
  const host = read("DesktopHost");
  const events = host.slice(host.indexOf('root.Flag("unityIndexChanged")'), host.indexOf('root.TryGetProperty("downloadProgress"'));
  assert.match(events, /root.Flag\("inspectionIndexChanged"\)[\s\S]*?if \(unityChanged \|\| inspectionChanged\)/);
  assert.match(events, /if \(unityChanged\) UnityIndexChanged\?\.Invoke\(\);\s*if \(inspectionChanged\) InspectionIndexChanged\?\.Invoke\(\);\s*continue;/);
  assert.doesNotMatch(events, /Interlocked|TrySetResult|Progress\?\.Invoke/);
  const library = read("LiveLibrary");
  const watch = library.slice(library.indexOf("host.InspectionIndexChanged +="), library.indexOf("host.UnityIndexChanged +="));
  assert.match(watch, /queue.TryEnqueue[\s\S]*?if \(client.Host == host\) ScheduleInspectionRefresh\(host\)/);
  assert.doesNotMatch(watch, /previewInstalls|visibleContents|avatarInstalls|OfferRefresh|ReloadLive/);
  assert.match(library, /inspectionIndex\.Stop\(\);[\s\S]*?inspectionDetails\?\.Stop\(\);/);
});

test("only visible inspection buttons receive coalesced cache labels without navigation or a new scan", () => {
  const schedule = files.split("private void ScheduleInspectionRefresh(")[1].split("\n    private ")[0];
  assert.match(schedule, /inspectionRows.Count == 0 && inspectionDetails == null[\s\S]*?inspectionIndex\.Changed[\s\S]*?client.Host != host/);
  assert.match(schedule, /summaries == summaryRevision\) QueueInspectionSummaries\(\)/);
  assert.match(read("UnityIndexRefresh"), /pending\?\.Cancel\(\)[\s\S]*?TimeSpan\.FromMilliseconds\(500\)[\s\S]*?!current.IsCancellationRequested\) refresh\(\)/);
  const batch = files.split("private void QueueInspectionSummaries(")[1].split("\n    private ")[0];
  assert.match(batch, /inspectionRows.ToLookup[\s\S]*?groups.Chunk\(512\)[\s\S]*?"inspectionSummaries"/);
  assert.match(batch, /revision != summaryRevision \|\| host != client.Host[\s\S]*?path != batch\[i\].Key[\s\S]*?previous == caption\) continue;[\s\S]*?button.Content = caption/);
  assert.doesNotMatch(schedule + batch, /Navigate\(|DrawPanel|ChangeView|Focus\(|"inspectionDetails"|ShowAsync|\.Hide\(/);
});

test("a visible stored report keeps its baseline, active scan and dialog while the index settles", () => {
  const watch = files.slice(files.indexOf("JsonObject DetailsCommand()"), files.indexOf("async Task Read(bool run)"));
  assert.match(watch, /"inspectionDetails"[\s\S]*?session.Baseline[\s\S]*?command\["baseline"\] = baseline.Id/);
  assert.match(watch, /latest\(\) && !closed && !loading && client.Host == host && revision == detailRevision/);
  assert.match(watch, /InspectionDisplay.CanRefresh[\s\S]*?local != true \|\| !Current\(\)[\s\S]*?await host.Send\(DetailsCommand\(\)\)/);
  assert.match(watch, /!Current\(\) \|\| displayed is \{ \} old && JsonElement.DeepEquals\(old, page\)\) return;\s*Draw\(page\)/);
  assert.doesNotMatch(watch, /requestId|ChangeView|\.Clear\(|CancelInspection|ShowAsync|\.Hide\(/);
  assert.match(files, /details == detailRevision && inspectionProgress == null[\s\S]*?inspectionDetails\?\.Changed\(\)/);
  assert.match(files, /watcher.Stop\(\);\s*if \(inspectionDetails == watcher\) inspectionDetails = null/);
});
