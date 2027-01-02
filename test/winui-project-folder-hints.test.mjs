import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const browse = read("native/LibManor/ProjectPages.cs");
const entry = read("native/LibManor/ProjectEntry.cs");
const row = read("native/LibManor/ProjectRowContent.cs").split(" FillEntry(")[1];
const actions = read("native/LibManor/LiveProjects.cs");

test("project namesakes keep their avatar-page folder hints across filters, cards, rows and detail", () => {
  assert.equal(read("src/pages/ProjectsPage.tsx").match(/className="project-name" title=\{project\.path\}/g)?.length, 2);
  assert.match(read("native/LibManor/AvatarProjects.cs"), /ProjectBrowseModel\.FolderHints\(state\.Projects\)/);
  assert.equal(browse.match(/ProjectBrowseModel\.FolderHints\(/g)?.length, 1);
  assert.match(browse, /var folderHints = ProjectBrowseModel\.FolderHints\(state\.Projects\);[^]*?Detail\(header, body, view, selected, selected == null \? null : folderHints\.GetValueOrDefault\(selected\)[^]*?var hidden =/);
  assert.match(browse, /void Inspect\(Section section\)[^]*?open\(project\.Id\);[^]*?Entry\(project, avatars, view\.Cards,[^]*?Inspect,[^]*?folderHints\.GetValueOrDefault\(project\), RegisterLink, out button\)/);
  assert.match(entry, /FillEntry\(frame, project,[^;]*history, folderHint, registerLink\);/);
  assert.match(entry, /Text\(string\.IsNullOrEmpty\(folderHint\) \? project\.Name : \$"\{project\.Name\}（\{folderHint\}）", 22\)/);
});

test("the distinguishing parent wraps independently from an ellipsized name without intercepting clicks", () => {
  assert.match(row, /Matched\(project\.Name, terms, 15\)[^]*?heading\.Children\.Add\(title\);\s*if \(!string\.IsNullOrEmpty\(folderHint\)\)/);
  assert.match(row, /Matched\(\$"（\{folderHint\}）", terms, 13\);\s*folder\.IsHitTestVisible = false;\s*heading\.Children\.Add\(folder\);/);
  assert.match(entry, /caption = \$"\{project\.Name\}（\{folderHint\}）";\s*if \(canInspect\) AutomationProperties\.SetName\(opener, caption\);\s*AutomationProperties\.SetName\(more, caption/);
  assert.match(entry, /var path = InspectionDisplay\.Label\(project\.ProjectFolder\);[^]*?ToolTipService\.SetToolTip\(name, path\);\s*AutomationProperties\.SetHelpText\(name, path\);/);
});

test("the open action adds the registered path to its current status while launch and copy keep their original targets", () => {
  assert.match(actions, /if \(Path\.IsPathFullyQualified\(project\.ProjectFolder\)\)\s*note \+= "\\n" \+ InspectionDisplay\.Label\(project\.ProjectFolder\);\s*ToolTipService\.SetToolTip\(launch, note\);\s*AutomationProperties\.SetHelpText\(launch, note\);/);
  assert.match(actions, /await ConfirmLive\("実際のプロジェクトを開きますか？"[^]*?CheckTarget\(\);[^]*?Request\("projectOpen", project\.Id\)/);
  assert.match(actions, /Copy\("プロジェクト名", project\.Name\)/);
  assert.match(actions, /Copy\("パス", project\.ProjectFolder\)/);
});
