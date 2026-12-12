import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// WebView2 runs the in-app browser's document-start script (AddScriptToExecuteOnDocumentCreated)
// before the parser has created `html`. Chromium's Page.addScriptToEvaluateOnNewDocument runs at
// the same point, so this catches a page that stays light until it has finished loading.
// The script is the one Rust builds (`browser_dark::force_dark_script(true)`); the Rust test
// `the_chromium_test_runs_the_current_document_start_script` keeps this copy current.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chromePath = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((file) => {
  try { return process.getBuiltinModule("node:fs").existsSync(file); } catch { return false; }
});
const fixture = readFileSync(new URL("./fixtures/force-dark-document-start.js", import.meta.url), "utf8").trimEnd();

// The inline script in <head> runs while the page is still being parsed, long before `load`.
// The image request is held open so the page cannot finish loading during the check.
const PAGE = `<!doctype html><html><head><script>
window.early = getComputedStyle(document.documentElement).filter;
</script></head><body style="background:#fff;color:#000"><p>page</p><img src="/slow.png"></body></html>`;

test("forced dark applies from the start of parsing when the script runs before html exists", { timeout: 60000, skip: chromePath ? false : "Chrome not installed (set CHROME_PATH)" }, async () => {
  let releaseImage;
  const held = new Promise((resolve) => { releaseImage = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.url === "/slow.png") {
      await held;
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = await mkdtemp(path.join(os.tmpdir(), "vrclibman-force-dark-"));
  const chrome = spawn(chromePath, ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let socket;
  try {
    let log = "";
    const wsUrl = await new Promise((resolve, reject) => {
      chrome.stderr.on("data", (chunk) => {
        log += chunk;
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (match) resolve(match[1]);
      });
      chrome.on("exit", () => reject(new Error(`Chrome exited: ${log}`)));
    });
    socket = new WebSocket(wsUrl);
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    let id = 0;
    const pending = new Map();
    const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const message = { id: ++id, method, params };
      if (sessionId) message.sessionId = sessionId;
      pending.set(message.id, { resolve, reject });
      socket.send(JSON.stringify(message));
    });
    socket.addEventListener("message", (event) => {
      const data = JSON.parse(event.data);
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      if (data.error) waiter.reject(new Error(JSON.stringify(data.error)));
      else waiter.resolve(data.result);
    });
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => call(method, params, sessionId);
    const evaluate = async (expression) => (await page("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    await page("Page.enable");
    await page("Page.addScriptToEvaluateOnNewDocument", { source: fixture });
    await page("Page.navigate", { url });
    for (let attempt = 0; (await evaluate("typeof window.early")) !== "string"; attempt++) {
      assert.ok(attempt < 200, "the page did not start parsing");
      await pause(25);
    }
    assert.equal(await evaluate("document.readyState === 'complete'"), false, "the check must run before the page has loaded");
    assert.equal(await evaluate("window.early"), "invert(1)", "the page is dark while it is still loading");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('img')).filter"), "invert(1)", "images are restored to their own colors");

    // The load-finished evaluation runs the same script again: it must not stack a second sheet.
    await evaluate(fixture);
    assert.equal(await evaluate("document.adoptedStyleSheets.length"), 1);
    // Turning the setting off removes it from the open page.
    await evaluate(fixture.replace("var enabled=true", "var enabled=false"));
    assert.equal(await evaluate("getComputedStyle(document.documentElement).filter"), "none");
    assert.equal(await evaluate("document.adoptedStyleSheets.length"), 0);
  } finally {
    releaseImage();
    socket?.close();
    chrome.kill();
    server.close();
    await new Promise((resolve) => (chrome.exitCode !== null ? resolve() : chrome.once("exit", resolve)));
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
});
