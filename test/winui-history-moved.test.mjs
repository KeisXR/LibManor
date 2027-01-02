import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const settings = read("native/LibManor/ProjectHistorySettings.cs");
const trial = read("native/LibManor/ProjectHistoryTrial.cs");
const moved = read("native/LibManor/ProjectHistoryMoved.cs");
const react = read("src/components/LocalHistoryTimeline.tsx");

function ordered(source, ...steps) {
  let offset = 0;
  for (const step of steps) {
    const at = source.indexOf(step, offset);
    assert.ok(at >= 0, "Missing or out of order: " + step);
    offset = at + step.length;
  }
}

test("moved histories are offered in enabled trial settings and before a new project's first capture", () => {
  ordered(settings, 'info.Flag("supported")', 'info.Text("locationError")', 'info.Text("registryError")',
    'IsTrial && committed && info.Rows("movedProjects")', "Current() && ticket == revision && committed");
  ordered(trial, "if (!enabled)", 'if (state == "none")',
    'IsTrial && info.Text("registryError") == "" && info.Rows("movedProjects")',
    "page.MovedProjectHistory(moved, Current, () => Read(), project.Id", "InitialLocation(info)", 'Send("preview")');
  ordered(moved, 'item.Rows("targets")', 'projectId == null || t.Text("id") == projectId',
    't.Text("path") != "" && t.Text("relinkKey") != ""');
});

test("the single matching folder skips selection, never consent, and the host gets only the chosen identity", () => {
  const caption = "移動先フォルダを選んで旧履歴に再紐付け…";
  assert.ok(react.includes(caption) && moved.includes(caption));
  const binding = moved.slice(moved.indexOf("var relink ="), moved.indexOf("AutomationProperties.SetName(relink"));
  ordered(binding, "targets.Length == 1 ? 0 : await PickOne", "if (index < 0 || !current()) return;",
    "var target = targets[index]", 'target.Text("id")', "移動前", "移動後", "履歴の保存先", "手動記録で再開",
    "if (!await ConfirmLive", "|| !current()) return;", "await Host.Send", '["action"] = "relinkMoved"',
    '["id"] = id', '["expectedLocation"] = target.Text("relinkKey")', '["confirmed"] = true',
    "OpenTrialHistory(id)", "finally { if (current()) await reload(); }");
  assert.doesNotMatch(binding, /\["(?:storePath|trackingId|projectPath|path|destination|automatic)"\]\s*=|"start"|"capture"/);
});

test("blocked records offer rescue and a missing destination can only be added to the project list", () => {
  ordered(moved, 'item.Text("blockedReason")', "InspectorNote(blocked)", "OpenRecovery",
    "else if (targets.Length == 0", "offerAdd = projectId == null", "else", "var relink =");
  const add = moved.slice(moved.indexOf("if (offerAdd)"));
  ordered(add, "移動先をプロジェクト一覧に追加", "PickImportPath(true)", "|| !current()) return;",
    '["op"] = "projectAdd"', "if (current()) await UpdateProjects(result)");
  assert.doesNotMatch(add, /relinkMoved|relinkKey|historyWork/);
});
