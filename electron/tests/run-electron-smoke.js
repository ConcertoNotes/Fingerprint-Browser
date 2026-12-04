"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Chromium can still write its profile while app.exit() is pending. The parent
// owns this directory and removes it only after all browser processes exit.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "prism-electron-smoke-"));
try {
  const result = spawnSync(require("electron"), [path.join(__dirname, "smoke-electron.js")], {
    stdio: "inherit",
    env: { ...process.env, PRISM_SMOKE_USER_DATA: userData },
    timeout: 90000,
  });
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
