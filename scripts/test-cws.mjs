// Smoke test a real, unpacked submission in a disposable headless browser, without BOOTH or pairing.
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createHash } from "node:crypto";

const root = resolve("dist-artifacts/cws");
const version = JSON.parse(readFileSync("package.json")).version;
const archive = join(root, "LibManor-" + version + "-chrome.zip");
const temp = mkdtempSync(join(tmpdir(), "libmanor-cws-"));
const extension = join(temp, "extension");
const executable = process.env.CHROME_PATH || "/usr/bin/chromium";

async function smoke(restart, migration = false) {
  const child = spawn(executable, [
    "--headless=new", "--no-first-run", "--disable-background-networking", "--disable-sync",
    "--disable-default-apps", "--disable-gpu", "--no-default-browser-check", "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging", "--user-data-dir=" + join(temp, "profile"),
    "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  await once(child, "spawn");
  const done = once(child, "exit");
  const pending = new Map();
  child.once("exit", () => {
    for (const callback of pending.values()) callback({ message: "browser exited" });
    pending.clear();
  });
  let seq = 0;
  let buffer = "";
  child.stdio[4].setEncoding("utf8").on("data", chunk => {
    const messages = (buffer + chunk).split("\0");
    buffer = messages.pop();
    for (const msg of messages) {
      const { id, result, error } = JSON.parse(msg);
      const callback = pending.get(id);
      if (!callback) continue;
      pending.delete(id);
      callback(error, result);
    }
  });
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (process.env.CWS_TRACE) console.log("CDP", method);
      const id = ++seq;
      const timer = setTimeout(() => reject(Error("Timeout: " + method)), 45000);
      pending.set(id, (error, result) => {
        clearTimeout(timer);
        if (error) reject(Error(method + ": " + error.message));
        else resolve(result);
      });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
  try {
    console.log((await call("Browser.getVersion")).product);
    const getTargets = async () => (await call("Target.getTargets")).targetInfos;
    const { id } = await call("Extensions.loadUnpacked", {path: extension});
    const base = "chrome-extension://" + id + "/";
    await pause(800);
    const {targetId} = await call("Target.createTarget", {url:base+"options.html"});
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => call(method, params, sessionId);
    const evaluate = async expression => {
      const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    await page("Emulation.setDeviceMetricsOverride", {width:1280, height:800, mobile:false, deviceScaleFactor:1});
    for (let i = 0; i < 60; i++) {
      if (await evaluate("document.querySelector('#link-chip')?.textContent==='未接続'")) break;
      await pause(100);
    }
    assert.ok((await getTargets()).some(t => t.url === base + "background.js" && t.type === "service_worker"));
    assert.equal(await evaluate('chrome.runtime.sendMessage({type:"connection"}).then(r=>r.hasToken)'), false);
    assert.equal(await evaluate("document.title"), "LibManor の設定");
    assert.equal(await evaluate("chrome.runtime.getManifest().version"), version);
    assert.equal(await evaluate("document.querySelector('#link-chip').textContent"), "未接続");
    assert.equal(await evaluate("document.querySelector('#auto-purchase').checked"), restart);
    assert.equal(await evaluate("VrcLibManShared.usesFolderUpdates()"), false);
    assert.equal(await evaluate("document.querySelector('#token').value"), "");
    assert.equal(await evaluate("chrome.permissions.contains({origins:['https://booth.pm/*']})"), true);
    assert.equal(await evaluate("chrome.permissions.contains({permissions:['activeTab']})"), false);
    if (migration) {
      assert.equal(await evaluate(`(async () => {
        const data = await VrcLibManStorage.local.get({ checkoutSeen: [], downloadLog: [] });
        const raw = await chrome.storage.local.get(null);
        if (data.checkoutSeen[0] !== "legacy-order" || data.downloadLog[0]?.filename !== "旧記録.zip" ||
            raw.checkoutSeen.v !== 1 || JSON.stringify(raw).includes("legacy-order")) return false;
        await chrome.storage.local.set({ checkoutSeen: raw.downloadLog });
        try { await VrcLibManStorage.local.get({ checkoutSeen: [] }); return false; }
        catch { return Boolean(document.querySelector("#storage-error")); }
      })()`), true);
      console.log("Migration from plaintext and rejection of swapped values OK");
      return;
    }
    if (!restart && process.env.CWS_SCREENSHOT !== "0") {
      await evaluate("document.fonts.ready.then(()=>true)");
      await pause(400);
      const png = Buffer.from((await page("Page.captureScreenshot", { format: "png" })).data, "base64");
      assert.equal(png.readUInt32BE(16), 1280);
      assert.equal(png.readUInt32BE(20), 800);
      writeFileSync(join(root, "settings-1280x800.png"), png);
    }
    if (!restart) {
      await evaluate("chrome.storage.local.set({extensionUpdate:{version:'99.0.0',stuck:true},reloadedFor:'99.0.0'})");
      assert.equal(await evaluate("chrome.runtime.sendMessage({type:'reload-extension'}).then(r=>r.managed)"), true);
      assert.equal(await evaluate("chrome.storage.local.get('extensionUpdate').then(x=>x.extensionUpdate)"), null);
    }
    await evaluate("document.querySelector('#auto-purchase').click()");
    for (let i = 0; i < 50; i++) {
      if (await evaluate("chrome.storage.local.get('autoPurchase').then(x=>x.autoPurchase)") === !restart) break;
      await pause(80);
    }
    assert.equal(await evaluate("chrome.storage.local.get('autoPurchase').then(x=>x.autoPurchase)"), !restart);
    // Keep the profile unpaired. Only store synthetic log rows, never start a delivery.
    if (!restart) {
      assert.equal(await evaluate(`(async () => {
        const sample = { downloadLog: [{ filename: "合成ファイル.zip" }], checkoutSeen: ["synthetic-order"] };
        const changed = new Promise(resolve => VrcLibManStorage.onChanged.addListener((changes, area) => {
          if (area === "local" && changes.downloadLog) resolve(changes.downloadLog.newValue[0].filename);
        }));
        await VrcLibManStorage.local.set(sample);
        const a = await chrome.storage.local.get(["downloadLog", "checkoutSeen"]);
        await VrcLibManStorage.local.set(sample);
        const b = await chrome.storage.local.get(["downloadLog", "checkoutSeen"]);
        return a.downloadLog.v === 1 && a.downloadLog.iv !== b.downloadLog.iv &&
          !JSON.stringify(a).includes("synthetic-order") && !JSON.stringify(a).includes("合成ファイル") &&
          await changed === "合成ファイル.zip";
      })()`), true);
    } else {
      assert.equal(await evaluate(`(async () => {
        const stored = await VrcLibManStorage.local.get({downloadLog: [], checkoutSeen: []});
        return stored.downloadLog[0]?.filename === "合成ファイル.zip" && stored.checkoutSeen[0] === "synthetic-order";
      })()`), true);
      console.log("Encrypted logs and order IDs survived restart");
      // Simulate a pre-upgrade profile for a third launch. Only this test's disposable storage is used.
      await evaluate(`(async () => {
        await chrome.storage.local.clear();
        await new Promise((resolve, reject) => {
          const request = indexedDB.deleteDatabase("libmanor-storage");
          request.onsuccess = resolve;
          request.onerror = reject;
        });
        await chrome.storage.local.set({
          checkoutSeen: ["legacy-order"], downloadLog: [{ filename: "旧記録.zip" }], autoPurchase: false,
        });
        return true;
      })()`);

    }
    if (!restart && process.env.CWS_DEMO_ART) {
      const { captureGallery } = await import("./cws-gallery.mjs");
      await captureGallery(page, evaluate, base, root, process.env.CWS_DEMO_ART);
    }
    console.log(restart ? "Restart and opt-out OK" : "First install and opt-in OK");
  } finally {
    const timeout = setTimeout(() => child.kill(), 4000);
    if (child.exitCode === null) void call("Browser.close").catch(() => child.kill());
    await done;
    clearTimeout(timeout);
  }
}

try {
  const report = JSON.parse(readFileSync(archive.replace(/\.zip$/, ".json")));
  assert.equal(createHash("sha256").update(readFileSync(archive)).digest("hex"), report.sha256);
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", "-c",
    "from scripts.cws_zip import unpack, Path, sys; unpack(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])",
    archive, extension, version]);
  await smoke(false);
  await smoke(true);
  await smoke(false, true);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 350 });
}
