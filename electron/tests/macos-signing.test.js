"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveSigningIdentity } = require("../scripts/seal-macos-app.cjs");

const development = { hash: "A".repeat(40), name: "Apple Development: Local Developer (TEAM)" };
const distribution = { hash: "B".repeat(40), name: "Developer ID Application: Local Developer (TEAM)" };

function harness(t, identities) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-signing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    env: {},
    pinFile: path.join(dir, "identity.json"),
    run: () => identities.map((item, index) => `  ${index + 1}) ${item.hash} "${item.name}"`).join("\n"),
  };
}

test("local signing uses an available certificate and preserves the pinned identity", (t) => {
  const options = harness(t, [development]);
  assert.deepEqual(resolveSigningIdentity(options), development);
  fs.writeFileSync(options.pinFile, JSON.stringify(development));
  options.run = harness(t, [distribution, development]).run;
  assert.deepEqual(resolveSigningIdentity(options), development);
  options.env.PRISM_MAC_SIGNING_IDENTITY = distribution.hash;
  assert.deepEqual(resolveSigningIdentity(options), distribution);
});

test("a missing or expired pinned certificate never silently changes app identity", (t) => {
  const options = harness(t, [distribution]);
  fs.writeFileSync(options.pinFile, JSON.stringify(development));
  assert.throws(() => resolveSigningIdentity(options), /certificate is unavailable/);
  options.env.CI = "true";
  assert.throws(() => resolveSigningIdentity(options), /certificate is unavailable/);
});

test("local ad-hoc signing requires explicit opt-in while CI without credentials can build", (t) => {
  const options = harness(t, []);
  assert.throws(() => resolveSigningIdentity(options), /No macOS signing certificate/);
  options.env.CI = "true";
  assert.equal(resolveSigningIdentity(options).hash, "-");
  options.env = { PRISM_MAC_SIGNING_IDENTITY: "-" };
  assert.equal(resolveSigningIdentity(options).hash, "-");
});

test("certificate selection prefers Developer ID and refuses ambiguous matches", (t) => {
  const options = harness(t, [development, distribution]);
  assert.deepEqual(resolveSigningIdentity(options), distribution);
  options.run = harness(t, [development, { ...development, hash: "C".repeat(40) }]).run;
  assert.throws(() => resolveSigningIdentity(options), /Multiple macOS signing certificates/);
});
