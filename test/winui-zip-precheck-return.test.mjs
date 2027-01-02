// ProjectTests.PrecheckSelection exercises the index mapping and the live
// archive model. These contracts cover the WinUI dialog boundaries.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const flow = read("native/LibManor/UnityImport.cs");
const single = flow.slice(flow.indexOf("private async Task<ImportNavigation> UnityImport("), flow.indexOf("private void OpenSetUnity("));
const inspection = flow.slice(flow.indexOf("private async Task<ImportNavigation> InspectAndDeliver("), flow.indexOf("private void RememberWindowsAvHint"));

test("returning from inspection checks only the entries retained at ZIP precheck", () => {
  const react = read("src/components/UnityOpenDialog.tsx");
  assert.match(react, /dialog\.entries\.filter\(\(entry\) => dialog\.keep\.has\(entry\)\)[^]*?checked: new Set\(previous\.entries\)/);
  assert.match(single, /await PickUnityArchive\([^]*?previous: chosen[^]*?var entries = chosen\.Select\(i => packages\[i\]\.Text\("entry"\)\)\.ToArray\(\)/);
  assert.match(single, /keepArchive: kind == "zip" && canChooseEntry\s*\? kept => chosen = UnityPrecheck\.RestoreArchiveChoices\(chosen, entries, kept\) : null/);
  assert.equal(flow.match(/keepArchive:/g)?.length, 1, "the set chooser keeps its own state");
  assert.match(inspection, /if \(check\.Navigation is \{ \} exit\) return exit;[^]*?if \(check\.Kept is \{ \} kept\)[^]*?fileReview = kept\.FileReview;\s*if \(fileReview\?\.ArchivePaths is \{ \} paths\) keepArchive\?\.Invoke\(paths\);/);
  assert.match(inspection, /if \(prepared\.Back\) return ImportNavigation\.ReselectFiles;/);
});

test("a restored ZIP selection goes through fresh destination and review requests", () => {
  assert.match(single, /while \(true\)[^]*?await UnityTarget\([^]*?var inspect = [^]*?inspect\["entries"\] = ProjectTransfer\.Values\(entries\);[^]*?await InspectAndDeliver\(inspect, pick.Target[^]*?if \(result == ImportNavigation\.ReselectFiles\)\s*\{\s*if \(canChooseEntry\) continue;/);
  assert.match(inspection, /requestId = Guid\.NewGuid\(\)[^]*?command\["target"\] = target\?\.DeepClone\(\)[^]*?keepArchive\?\.Invoke\(paths\);[^]*?command\["direct"\] = false;[^]*?owner\.BeginReview\(\)[^]*?channel\.Send\(command\)/);
  assert.match(inspection, /finally\s*\{\s*if \(!finished\)[^]*?"cancelReview"/);
});
