// Exercise the real receiver on its test-only random port. Never log a token or
// use a user's profile, project, extension, Unity editor, or normal receiver.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stageUnity } from "../../scripts/stage-unity.mjs";
import { avatarFixture } from "./saved-avatars.mjs";

export async function unityLink(call, root) {
  await call("trialStart", { mode: "empty" });
  const trial = join(root, "trial");
  const tokenFile = join(trial, "uno-live", "unity-token");
  const confirm = { confirmed: true };
  assert.equal((await call("editorStatus")).enabled, false);
  await assert.rejects(readFile(tokenFile), { code: "ENOENT" });
  await assert.rejects(call("editorEnable", { enabled: true }), /確認/);
  await assert.rejects(call("editorDrafts"));
  const bundle = stageUnity("trial", trial);
  const project = join(root, "Wardrobe");
  const dir = join(root, "PackagesForTest");
  for (const name of ["Assets", "Packages", "ProjectSettings"]) await mkdir(join(project, name), { recursive: true });
  await mkdir(dir);
  const manifest = join(project,"Packages","manifest.json");
  await writeFile(join(project,"ProjectSettings","ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
  await writeFile(manifest, '{"dependencies":{}}');
  await avatarFixture(project, dir);
  const { id } = (await call("projectAdd", { path: project })).projects.find(p => p.name === "Wardrobe");
  const boothId = "7331411", filename = "Outfit.unitypackage";
  await call("json", { json: JSON.stringify({ products: [{ boothId, title: "検証用ワンピース", boothCategoryName: "3D衣装", files: [{ filename }] }] }) });
  await call("folder", { path: dir });
  await call("scan");
  const outfit = (await call("unlinked")).files.find(f => f.filename === filename);
  if (outfit) await call("link", { path: outfit.path, id: boothId });
  await call("projectScan", { id });

  const status = await call("editorEnable", { enabled: true, ...confirm });
  assert.ok(status.enabled && !status.autoThumb && Number.isInteger(status.port) && status.port > 0 && status.port !== 17321);
  assert.equal((await call("status")).listening, false, "Unity does not enable the browser extension");
  let base = "http://127.0.0.1:" + status.port;
  const request = (path, body, headers = {}) => fetch(base + path, {
    method: "POST", body: JSON.stringify(body), redirect: "error",
    headers: { "Content-Type":"application/json", ...headers }
  });
  const readToken = async () => {
    const secret = (await readFile(tokenFile, "utf8")).trim();
    assert.ok(/^[0-9a-f]{32}$/.test(secret));
    const nonce = randomBytes(32);
    const hello = await request("/unity/hello", { nonce: nonce.toString("hex") });
    assert.equal(hello.status, 200);
    const proof = createHmac("sha256", secret).update("vrclibman-unity-server-proof-v1").update(nonce).digest("hex");
    assert.ok((await hello.json()).proof === proof, "trial receiver failed Unity proof");
    return secret;
  };
  const old = await readToken();
  assert.ok(!JSON.stringify(status).includes(old));
  await assert.rejects(call("editorRenew"));
  await call("editorRenew", confirm);
  const token = await readToken();
  assert.ok(old !== token);
  const send = (op, body) => request("/unity/" + op, body, { Authorization: "Bearer " + token });
  assert.equal((await request("/unity/hello", {}, { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await request("/unity/project", { project })).status, 401);
  assert.equal((await request("/mcp/hello", {})).status, 403);
  // The trial's ImportQueue always checks history before opening a package.
  // Only the paired editor can receive a definitive "disabled" reply.
  assert.equal((await request("/unity/history-status", { project })).status, 401);
  assert.equal((await request("/unity/history-status", { project }, {
    Origin:"https://example.invalid", Authorization:"Bearer " + token
  })).status, 403);
  const history = await send("history-status", { project });
  assert.equal(history.status, 200);
  const initialHistory = await history.json();
  assert.equal(initialHistory.projectState, "disabled");
  assert.equal((await send("history-unknown", { project })).status, 403);
  const visual = await send("visual-config", { project });
  assert.equal(visual.status, initialHistory.supported ? 200 : 403);
  if (visual.ok) assert.equal((await visual.json()).enabled, false);
  assert.equal((await send("visual-unknown", { project })).status, 403);
  assert.equal((await send("open", { project })).status, 200);
  assert.equal((await call("editorDrafts", { takeRoute: true })).route, "#/projects/" + id);
  assert.equal((await call("editorDrafts", { takeRoute: true })).route, null);
  assert.equal((await call("editorAutoThumb", { enabled: true, ...confirm })).autoThumb, true);

  await assert.rejects(call("editorInstall", { id }));
  await assert.rejects(call("editorInstall", { id: "0000000000000000", ...confirm }));
  assert.equal(await readFile(manifest, "utf8"), '{"dependencies":{}}');
  await call("editorInstall", { id, ...confirm });
  const pkg = "app.vrclibman.unity";
  const installed = join(trial,"uno-live","unity-package",pkg);
  assert.equal(join(status.folder), installed);
  const entry = JSON.parse(await readFile(manifest, "utf8")).dependencies[pkg];
  assert.ok(entry.replaceAll("\\", "/").endsWith("/trial/uno-live/unity-package/" + pkg));
  const staged = await readFile(join(bundle, "Editor/Bridge.cs"), "utf8");
  assert.equal(await readFile(join(installed, "Editor/Bridge.cs"), "utf8"), staged);
  assert.ok(!staged.includes("VRCLIBMAN_IDENTIFIER") && !staged.includes("app.libmanor.desktop"));
  await assert.rejects(call("editorInstall", { id, ...confirm }));
  await assert.rejects(call("editorCapture", { id, key: "fake" }));

  const avatars = (await call("savedAvatars", { id })).avatars;
  const scene = avatars.find(a => a.kind === "scene");
  const portrait = { id, key: scene.key };
  const target = { source: "Assets/Weekend.unity", objectId: "1", revision: "a".repeat(32) };
  const png = (await readFile(new URL("../../src-tauri/icons/libmanor/48x48.png", import.meta.url))).toString("base64");
  const query = async () => (await (await send("avatar-portraits", { project, avatars: [target] })).json()).capture;
  const photo = () => send("avatar-portrait", { project, ...target, png });
  await assert.rejects(call("editorCapture", portrait));
  assert.equal((await photo()).status, 400);
  assert.deepEqual(await query(), [0]);
  assert.equal((await photo()).status, 200);
  const uploaded = (await call("savedAvatars", { id })).avatars.find(a => a.key === scene.key);
  assert.ok(uploaded.portraitOnline && uploaded.portraitPath && !uploaded.portraitManual);
  assert.deepEqual(await query(), []);
  await call("editorCapture", portrait);
  assert.deepEqual(await query(), [0]);
  assert.equal((await photo()).status, 200);
  const local = await call("savedAvatarPrepare", { id, key: avatars[0].key });
  const drafts = async () => (await call("editorDrafts")).drafts;
  assert.deepEqual(await drafts(), []);
  await assert.rejects(call("editorDismiss", { id: local.id }));
  const sendChunk = data => send("avatar-set", data);
  const requestId = randomBytes(16).toString("hex");
  const refs = [{ guid: "b2111111111111111111111111111111", part: 1, kind: "mesh", state: "active" }];
  const initial = { requestId, project, name: "編集中", refs };
  assert.equal((await sendChunk(initial)).status, 200);
  assert.deepEqual(await drafts(), []);
  assert.equal((await sendChunk({ requestId, sequence: 1, last: true })).status, 200);
  const [draft] = await drafts();
  assert.equal(draft.projectId, id);
  assert.equal(draft.items[0].boothId, boothId);
  assert.equal((await call("load")).sets.length, 0);
  await assert.rejects(call("savedAvatarDismiss", { id: draft.id }));
  const selection = { id: draft.id, name: "編集中", boothIds: [boothId], toolKinds: [], avatarId: null };
  await assert.rejects(call("editorCreate", { selection: { ...selection, id: local.id } }));
  await assert.rejects(call("editorCreate", { selection: { ...selection, boothIds: ["999999"] } }));
  const saved = await call("editorCreate", { selection });
  assert.deepEqual((await call("load")).sets.find(s => s.id === saved.id).ids, [boothId]);
  await assert.rejects(call("editorCreate", { selection }));
  assert.deepEqual(await drafts(), []);
  const sendDraft = async () => {
    assert.equal((await sendChunk({ ...initial, requestId: randomBytes(16).toString("hex"), last: true })).status, 200);
    return (await drafts())[0];
  };
  const cancelled = await sendDraft();
  await call("editorDismiss", { id: cancelled.id });
  assert.deepEqual(await drafts(), []);
  const interrupted = await sendDraft();
  assert.equal((await call("editorEnable", { enabled: false, ...confirm })).enabled, false);
  await assert.rejects(readFile(tokenFile), { code: "ENOENT" });
  await assert.rejects(request("/unity/hello", {}), error => error.cause?.code === "ECONNREFUSED");
  assert.ok(!(await call("savedAvatars", { id })).avatars.some(a => a.portraitOnline));
  await call("savedAvatarDismiss", { id: local.id });
  const restarted = await call("editorEnable", { enabled: true, ...confirm });
  base = "http://127.0.0.1:" + restarted.port;
  assert.equal(restarted.autoThumb, false);
  assert.ok(await readToken() !== token);
  assert.deepEqual(await drafts(), []);
  await assert.rejects(call("editorCreate", { selection: { ...selection, id: interrupted.id } }));
}
