"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { buildChromeIdentity } = require("../fingerprint-cdp");
const { compareRuntimeFingerprint, inspectRuntimeFingerprint } = require("../runtime-inspection");

const identity = buildChromeIdentity({ timezone: "Asia/Taipei" }, "154.0.0.0");

function mockPage(execute) {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getURL: () => "https://example.test/",
    debugger: { isAttached: () => true },
    executeJavaScript: execute,
  });
}

test("inspection distinguishes an actual mismatch from an unavailable page API", () => {
  const checks = compareRuntimeFingerprint(identity, {
    timezone: "America/New_York", screenWidth: identity.screen.width,
    deviceMemory: null, userAgent: { secret: "never render arbitrary objects" },
    languages: identity.languages,
  });
  assert.equal(checks.find(x => x.key === "timezone").status, "mismatch");
  assert.equal(checks.find(x => x.key === "screenWidth").status, "match");
  assert.equal(checks.find(x => x.key === "deviceMemory").status, "unavailable");
  assert.equal(checks.find(x => x.key === "userAgent").observed, null);
  assert.equal(checks.find(x => x.key === "languages").status, "match");
});

test("inspection times out a hung renderer and releases its navigation listener", async () => {
  const page = mockPage(() => new Promise(() => {}));
  await assert.rejects(inspectRuntimeFingerprint(page, identity, 20), /did not respond/);
  assert.equal(page.listenerCount("did-start-navigation"), 0);
});

test("inspection discards observations when the document navigates during the check", async () => {
  const page = mockPage(async () => {
    page.emit("did-start-navigation", {}, "https://example.test/next", false, true);
    return { timezone: identity.timezone };
  });
  await assert.rejects(inspectRuntimeFingerprint(page, identity), /page changed/);
  assert.equal(page.listenerCount("did-start-navigation"), 0);
});

test("inspection reports a detached settings connection without claiming full isolation", async () => {
  const page = mockPage(async () => ({ timezone: identity.timezone }));
  page.debugger.isAttached = () => false;
  const result = await inspectRuntimeFingerprint(page, identity);
  assert.equal(result.debuggerAttached, false);
  assert.equal(result.chromiumVersion, identity.fullChromeVersion);
  assert.equal(result.checks.find(x => x.key === "timezone").status, "match");
  assert.equal(page.listenerCount("did-start-navigation"), 0);
});

test("inspection does not probe internal pages or claim disabled overrides are applied", async () => {
  const page = mockPage(() => { throw new Error("must not execute"); });
  page.getURL = () => "data:text/html,new-tab";
  await assert.rejects(inspectRuntimeFingerprint(page, identity), /Open a website/);
  const checks = compareRuntimeFingerprint({ ...identity, webglPolicy: "off", canvasPolicy: "off", webrtcPolicy: "real" });
  assert.ok(!checks.some(x => x.key.startsWith("webgl") || x.key === "canvasStable" || x.key === "webRtcBlocked"));
});
