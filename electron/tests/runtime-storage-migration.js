"use strict";

// Optional real upgrade check:
// node tests/runtime-storage-migration.js /path/to/previous/Electron
// The parent keeps one local origin and one disposable profile across both runtimes.
const assert = require("node:assert/strict");

if (process.versions.electron) {
  const { app, BrowserWindow, session } = require("electron");
  app.setPath("userData", process.env.PRISM_MIGRATION_DATA);
  app.commandLine.appendSwitch("use-mock-keychain"); // Synthetic fixture only; never touch the user's keychain.
  app.whenReady().then(async () => {
    const ses = session.fromPartition("persist:prism_migration");
    const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, nodeIntegration: false } });
    const url = process.env.PRISM_MIGRATION_URL;
    await win.loadURL(url);
    if (process.env.PRISM_MIGRATION_PHASE === "write") {
      await ses.cookies.set({ url, name: "upgrade_fixture", value: "retained", httpOnly: true, expirationDate: Date.now() / 1000 + 3600 });
      await win.webContents.executeJavaScript('localStorage.setItem("upgrade_fixture", "retained")');
      ses.flushStorageData();
      await ses.cookies.flushStore();
    } else {
      const cookies = await ses.cookies.get({ url, name: "upgrade_fixture" });
      assert.equal(cookies.length, 1, "The prior runtime's persistent cookie must survive");
      assert.equal(cookies[0].value, "retained");
      assert.equal(cookies[0].httpOnly, true);
      assert.equal(await win.webContents.executeJavaScript('localStorage.getItem("upgrade_fixture")'), "retained");
      assert.deepEqual(await session.fromPartition("persist:prism_other").cookies.get({ url }), []);
    }
    process.stdout.write(`STORAGE_${process.env.PRISM_MIGRATION_PHASE.toUpperCase()}_PASS electron=${process.versions.electron}\n`);
    win.destroy();
    app.quit();
  }).catch(err => {
    process.stderr.write(`${err.stack}\n`);
    app.exit(1);
  });
} else {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const http = require("node:http");
  const { spawn } = require("node:child_process");

  async function main() {
    const previous = process.argv[2];
    assert.ok(previous && fs.existsSync(previous), "Pass a previous Electron executable");
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), "prism-storage-upgrade-"));
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<title>Local storage migration fixture</title>");
    });
    try {
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      for (const [binary, phase] of [[previous, "write"], [require("electron"), "read"]]) {
        await new Promise((resolve, reject) => {
          const child = spawn(binary, [__filename], {
            stdio: "inherit",
            env: { ...process.env, PRISM_MIGRATION_DATA: userData, PRISM_MIGRATION_PHASE: phase,
              PRISM_MIGRATION_URL: `http://127.0.0.1:${server.address().port}/` },
          });
          const timeout = setTimeout(() => child.kill("SIGTERM"), 30000);
          child.once("error", err => { clearTimeout(timeout); reject(err); });
          child.once("exit", code => {
            clearTimeout(timeout);
            if (code === 0) resolve(); else reject(new Error(`${phase} runtime failed: ${code}`));
          });
        });
      }
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  main().catch(err => { process.stderr.write(`${err.stack}\n`); process.exitCode = 1; });
}
