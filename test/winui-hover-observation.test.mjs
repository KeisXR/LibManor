import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const samples = readFileSync(new URL("../native/tests/HoverSamples.cs", import.meta.url), "utf8");
const observation = samples.split("private static bool MatchesBackground")[0];

test("exit observation rechecks the laid-out row independently of production hover", () => {
  assert.match(observation, /if \(bounds\.Width <= 0 \|\| bounds\.Height <= 0\) return null;\s*if \(point\.X < bounds\.X/);
  const controls = readFileSync(new URL("../native/LibManor/BrowseControls.cs", import.meta.url), "utf8");
  assert.match(controls, /frame\.IsLoaded && RowBounds\(frame, e\) == false[\s\S]*?frame\.ActualHeight <= 0\) return null;\s*return ProbeRow\(frame, content, point\)/);
  assert.match(controls, /if \(!Inside\(frame, e\)\)\s*\{\s*#if WINDOWS\s*if \(hover\.Owner == e\.Pointer\.PointerId\) position = e\.GetCurrentPoint\(null\)\.Position;\s*#endif\s*if \(hover\.Active\) hover\.Exit\(e\.Pointer\.PointerId, CheckRowExit\(frame, e\)\)/);
  assert.doesNotMatch(observation, /BrowseControls\.(?:CheckRowExit|HitRow)\(/);
  assert.match(observation, /ObserveExitAt\(region, e\.GetCurrentPoint\(null\)\.Position\)/);
  assert.match(observation, /return \(\) =>[\s\S]*?region\.TransformToVisual\(null\)\.TransformBounds[\s\S]*?point\.X >= bounds\.X \+ bounds\.Width[\s\S]*?FindElementsInHostCoordinates\(point, content\)/);
  assert.match(observation, /if \(hit == region\) return true;[\s\S]*?if \(parent == first\) return null;\s*return false;/);
  assert.match(observation, /PointerExitedEvent[\s\S]*?owner != e\.Pointer\.PointerId[\s\S]*?verifyExit = ObserveExit\(region, e\)/);
});

test("only a zero-size surface watches root input and releases its temporary handlers", () => {
  const source = readFileSync(new URL("../native/LibManor/BrowseControls.cs", import.meta.url), "utf8");
  const wait = source.split("private static Action? WaitForRowSize(")[1].split("internal static bool HitRow(")[0];
  assert.match(wait, /frame\.ActualWidth > 0 && frame\.ActualHeight > 0[^]*?return null;/);
  assert.match(wait, /frame\.SizeChanged -= Sized;[^]*?Cancel\(\);\s*ready\(\);[^]*?frame\.SizeChanged \+= Sized;/);
  for (const event of ["Moved", "Exited", "Pressed", "Canceled"]) {
    const hook = "UIElement.Pointer" + event + "Event, ";
    const handler = wait.split("root.AddHandler(" + hook)[1].split(", true)")[0];
    assert.ok(wait.includes("root.RemoveHandler(" + hook + handler + ");"));
  }
  assert.match(samples, /if \(\+\+zero == 1\) hover\.Exit[^]*?if \(zero >= 6 && probes > 0\) surface\.Width = 96;/);
});

test("unresolved hits get their own counts and never hide a later confirmed loss", () => {
  const render = observation.split("void Observe(object? sender, object args)")[1].split("region.AddHandler")[0];
  assert.match(render, /var hit = verifyExit\(\);\s*if \(hit == false\) \{ Stop\(End\.Left\); return; \}\s*if \(hit == true\) verifyExit = null;/);
  assert.match(render, /if \(verifyExit != null\)\s*\{\s*gapFrames\+\+;\s*if \(correct == false\) gapMisses\+\+;\s*\}\s*else if \(correct == null\) unknown\+\+;/);
  assert.match(render, /if \(afterExit\)\s*\{\s*exitFrames\+\+;\s*if \(correct == false\) exitMisses\+\+;/);
  assert.match(render, /if \(elapsed >= WindowMs\) Stop\(End\.Complete\);/);
});

test("the smoke report exposes only aggregates and clears each pending point on movement and teardown", () => {
  assert.match(observation, /^#if LIBMANOR_TRIAL_SMOKE/);
  const label = observation.split("internal string Label =>")[1].split("internal Action Attach")[0];
  for (const field of ["exitFrames", "exitMisses", "gapFrames", "gapMisses"])
    assert.ok(label.includes("{" + field + "}"));
  assert.doesNotMatch(label, /[Pp]oint|[Cc]ontent|[Tt]ext|[Oo]wner|[Pp]osition|[Rr]egion/);
  assert.match(observation, /void Stop\(End reason\)\s*\{\s*verifyExit = null;\s*owner = null;/);
  assert.match(observation, /void Moved\([\s\S]*?verifyExit = null;\s*afterExit = false;/);
  assert.doesNotMatch(observation, /File\.|Console\.|Debug\.|\.Handled\s*=|\.Background\s*=/);
});
