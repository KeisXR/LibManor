import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DOMParser } from "linkedom";
import { storeConfig, storeIdentity, storeLogos, storeManifest } from "../scripts/build-msstore.mjs";

const env = {
  MSSTORE_IDENTITY_NAME: "Example.LibManor",
  MSSTORE_PUBLISHER: "CN=Example",
  MSSTORE_PUBLISHER_DISPLAY_NAME: 'Example & "Test"',
  MSSTORE_PRODUCT_ID: "9AB123456789",
};
const config = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));

test("MSIX shares the desktop identity, release version, schemes and launch contract", () => {
  const identity = storeIdentity(env);
  const patch = storeConfig(identity);
  assert.equal(patch.identifier, undefined);
  assert.equal(patch.plugins.updater, null);
  assert.equal(patch.plugins["libmanor-store"].productId, env.MSSTORE_PRODUCT_ID);
  assert.equal(config.bundle.targets.includes("nsis"), true);
  assert.ok(config.plugins.updater.endpoints[0].startsWith("https://github.com/"));
  const doc = new DOMParser().parseFromString(storeManifest(config, identity), "text/xml");
  const element = name => doc.getElementsByTagName(name)[0];
  assert.equal(element("Identity").getAttribute("Version"), config.version + ".0");
  assert.equal(element("Identity").getAttribute("Name"), identity.name);
  assert.equal(element("Identity").getAttribute("Publisher"), identity.publisher);
  assert.equal(element("PublisherDisplayName").textContent, identity.display);
  const alias = element("uap5:ExecutionAlias").getAttribute("Alias");
  assert.equal(alias, "LibManor.exe");
  assert.equal(element("Application").getAttribute("Executable"), alias);
  assert.deepEqual(Array.from(doc.getElementsByTagName("uap:Protocol"), el => el.getAttribute("Name")), ["libmanor", "vrclibman"]);
  const task = element("desktop:StartupTask");
  assert.equal(task.getAttribute("TaskId"), "LibManorStartup");
  assert.equal(task.getAttribute("Enabled"), "false");
  assert.equal(task.parentElement.getAttribute("uap10:Parameters"), "--vrclibman-autostart");
  for (const [logo, size] of Object.entries({StoreLogo: 50, Square44x44Logo: 44, Square150x150Logo: 150})) {
    const png = readFileSync(`src-tauri/icons/libmanor/${logo}.png`);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
  }
});

test("Store taskbar icons use transparent desktop artwork for light and dark themes", () => {
  const doc = new DOMParser().parseFromString(storeManifest(config, storeIdentity(env)), "text/xml");
  const visual = doc.getElementsByTagName("uap:VisualElements")[0];
  assert.equal(visual.getAttribute("BackgroundColor"), "transparent");
  assert.equal(visual.getAttribute("Square44x44Logo"), "Assets\\Square44x44Logo.png");
  const logos = storeLogos();
  for (const size of [16, 24, 32, 44, 48, 64, 128, 256]) {
    const name = `Square44x44Logo.targetsize-${size}_altform-`;
    const png = logos.get(name + "unplated.png");
    assert.equal(png[25], 6);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
    assert.deepEqual(logos.get(name + "lightunplated.png"), png);
  }
});

test("Store releases exercise history with Git from the unpacked MSIX", () => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  assert.match(workflow, /npm run build:msstore -- --test-history/);
  const build = readFileSync("scripts/build-msstore.mjs", "utf8");
  assert.match(build, /stageStoreGit\(root, stage\)/);
  assert.match(build, /VRCLIBMAN_LOCAL_HISTORY_GIT: join\(payload, "git\/git.exe"\)/);
  const cargo = readFileSync("scripts/local-history/cargo.mjs", "utf8");
  assert.match(cargo, /command === "msstore"\s*\? \["build", "--locked"[\s\S]+?"experimental-local-history,tauri\/custom-protocol"/);
});

test("MSIX uses default virtualization and grants only runFullTrust", () => {
  const manifest = storeManifest(config, storeIdentity(env));
  assert.doesNotMatch(manifest, /virtualiz|ExcludedDirector|KnownFolder/i);
  const doc = new DOMParser().parseFromString(manifest, "text/xml");
  assert.deepEqual(Array.from(doc.getElementsByTagName("rescap:Capability"), el => el.getAttribute("Name")), ["runFullTrust"]);
  assert.deepEqual(storeConfig(storeIdentity(env)).app.security.assetProtocol.scope, []);
});

test("Store packaging rejects missing Partner Center values, test publishers and other channels", () => {
  for (const name of Object.keys(env)) assert.throws(() => storeIdentity({ ...env, [name]: "" }));
  assert.throws(() => storeIdentity({ ...env, MSSTORE_PUBLISHER: "CN=Test, OID.2.25.311729368913984317654407730594956997722=1" }));
  assert.throws(() => storeIdentity({ ...env, MSSTORE_PRODUCT_ID: "a&b" }));
  for (const change of [{ version: "2.2.0.3" }, { version: "2.65536.0" }, { identifier: "app.libmanor.preview" }]) {
    assert.throws(() => storeManifest({ ...config, ...change }, storeIdentity(env)));
  }
});
