"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const {
  ensureFernetKey,
  generateFernetKey,
  isValidFernetKey,
  parseErrorPayload,
  SidecarManager,
} = require("../sidecar");
const {
  cookieToPortableItem,
  portableItemToElectronSetDetails,
} = require("../cookies");
const {
  WorkspaceManager,
  isTabDevToolsShortcut,
  partitionNameForProfile,
} = require("../workspace-manager");

test("Fernet secret key generator creates 44-char Python-compatible keys and persists with 0600", () => {
  const key = generateFernetKey();
  assert.equal(key.length, 44);
  assert.ok(isValidFernetKey(key));
  assert.equal(isValidFernetKey("not-a-key"), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-key-test-"));
  const origEnvKey = process.env.CPM_SECRET_KEY;
  delete process.env.CPM_SECRET_KEY;
  try {
    const first = ensureFernetKey(tmpDir);
    const second = ensureFernetKey(tmpDir);
    assert.equal(first, second);
    assert.ok(isValidFernetKey(first));
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(tmpDir, "secret.key")).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Refuses to silently fabricate a key if profiles.db already exists without secret.key
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "prism-key-db-"));
    fs.writeFileSync(path.join(tmpDir2, "profiles.db"), "sqlite-stub");
    assert.throws(() => ensureFernetKey(tmpDir2), /Missing secret\.key/);
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  } finally {
    if (origEnvKey !== undefined) {
      process.env.CPM_SECRET_KEY = origEnvKey;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sidecar catalog receives the live Chromium version, not an inherited override", () => {
  const manager = new SidecarManager({
    isPackaged: false,
    userDataDir: os.tmpdir(),
    chromiumVersion: "134.0.6998.205",
    distribution: { edition: "standard" },
  });
  const options = {
    port: 12345,
    dbPath: "/test/profiles.db",
    secretKey: "test-key",
    baseEnv: { CPM_EMBEDDED_CHROMIUM_VERSION: "999.0.0.0" },
  };
  assert.equal(manager.buildEnv(options).CPM_EMBEDDED_CHROMIUM_VERSION, "134.0.6998.205");
  for (const version of [null, "unknown", "136", "136.0.0.0 invalid"]) {
    const unknown = new SidecarManager({
      isPackaged: false,
      userDataDir: os.tmpdir(),
      chromiumVersion: version,
      distribution: { edition: "standard" },
    });
    assert.equal(unknown.buildEnv(options).CPM_EMBEDDED_CHROMIUM_VERSION, undefined);
  }
});

test("parseErrorPayload preserves structured 409 exit_ip_drift details cleanly", () => {
  const parsed = parseErrorPayload(
    409,
    {
      error: {
        code: "exit_ip_drift",
        message: "Exit IP changed from US to JP",
        details: [
          {
            previous_ip: "1.2.3.4",
            previous_country: "US",
            current_ip: "5.6.7.8",
            current_country: "JP",
            country_changed: true,
          },
        ],
      },
    },
    ""
  );
  assert.deepEqual(parsed, {
    ok: false,
    status: 409,
    code: "exit_ip_drift",
    message: "Exit IP changed from US to JP",
    details: [
      {
        previous_ip: "1.2.3.4",
        previous_country: "US",
        current_ip: "5.6.7.8",
        current_country: "JP",
        country_changed: true,
      },
    ],
  });
});

test("cookie conversion preserves hostOnly (__Host-*) vs domain cookies and SameSite", () => {
  const hostOnlyDetails = portableItemToElectronSetDetails({
    name: "__Host-sid",
    value: "abc123",
    domain: "example.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
    hostOnly: true,
    expires: -1,
  });
  assert.equal(hostOnlyDetails.url, "https://example.com/");
  assert.equal("domain" in hostOnlyDetails, false);
  assert.equal("expirationDate" in hostOnlyDetails, false);
  assert.equal(hostOnlyDetails.sameSite, "strict");

  const domainDetails = portableItemToElectronSetDetails({
    name: "pref",
    value: "1",
    domain: ".amazon.com",
    path: "/",
    secure: true,
    httpOnly: false,
    sameSite: "None",
    expires: 1900000000,
  });
  assert.equal(domainDetails.domain, ".amazon.com");
  assert.equal(domainDetails.sameSite, "no_restriction");
  assert.equal(domainDetails.expirationDate, 1900000000);

  const exported = cookieToPortableItem({
    name: "pref",
    value: "1",
    domain: ".amazon.com",
    path: "/",
    secure: true,
    httpOnly: false,
    sameSite: "no_restriction",
    hostOnly: false,
    session: false,
    expirationDate: 1900000000,
  });
  assert.equal(exported.sameSite, "None");
  assert.equal(exported.expires, 1900000000);
});

function createMockElectronHarness() {
  const attachedViews = [];
  const sentMessages = [];
  const sessions = new Map();

  const mainWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send(channel, payload) {
        sentMessages.push({ channel, payload });
      },
    },
    contentView: {
      addChildView(view) {
        attachedViews.push(view);
      },
      removeChildView(view) {
        const idx = attachedViews.indexOf(view);
        if (idx >= 0) attachedViews.splice(idx, 1);
      },
    },
  };

  const sessionModule = {
    fromPartition(partition) {
      if (sessions.has(partition)) {
        return sessions.get(partition);
      }
      const cookieStore = [];
      const ses = {
        partition,
        proxyConfig: null,
        userAgent: null,
        acceptLanguage: null,
        beforeSendHandler: null,
        cleared: false,
        async setProxy(cfg) {
          this.proxyConfig = cfg;
        },
        async closeAllConnections() {
          this.closedConnections = (this.closedConnections || 0) + 1;
        },
        setUserAgent(ua, acceptLang) {
          this.userAgent = ua;
          this.acceptLanguage = acceptLang;
        },
        webRequest: {
          onBeforeSendHeaders(fn) {
            ses.beforeSendHandler = fn;
          },
        },
        cookies: {
          async get() {
            return [...cookieStore];
          },
          async set(details) {
            cookieStore.push({
              name: details.name,
              value: details.value,
              domain: details.domain || new URL(details.url).hostname,
              path: details.path || "/",
              secure: Boolean(details.secure),
              httpOnly: Boolean(details.httpOnly),
              sameSite: details.sameSite || "lax",
              hostOnly: !details.domain,
              session: details.expirationDate == null,
              expirationDate: details.expirationDate,
            });
          },
          async remove(url, name) {
            for (let i = cookieStore.length - 1; i >= 0; i -= 1) {
              if (cookieStore[i].name === name) {
                cookieStore.splice(i, 1);
              }
            }
          },
          async flushStore() {},
        },
        async clearStorageData() {
          cookieStore.length = 0;
          this.cleared = true;
        },
        async clearCache() {},
        async clearAuthCache() {},
      };
      sessions.set(partition, ses);
      return ses;
    },
  };

  class MockWebContentsView {
    constructor(options) {
      this.options = options;
      this.bounds = null;
      const wc = new EventEmitter();
      wc._destroyed = false;
      wc.loadedUrls = [];
      wc.cdpCommands = [];
      wc.windowOpenHandler = null;
      wc.webrtcPolicy = null;
      wc.isDestroyed = () => wc._destroyed;
      wc.setWebRTCIPHandlingPolicy = (p) => {
        wc.webrtcPolicy = p;
      };
      wc.setUserAgent = (ua) => {
        wc.ua = ua;
      };
      wc.setWindowOpenHandler = (fn) => {
        wc.windowOpenHandler = fn;
      };
      wc.navigationHistory = {
        canGoBack: () => false,
        canGoForward: () => false,
        goBack: () => {},
        goForward: () => {},
      };
      wc.loadURL = async (url) => {
        wc.loadedUrls.push(url);
      };
      wc.reload = () => {
        wc.reloaded = (wc.reloaded || 0) + 1;
      };
      wc.stop = () => {};
      wc._devToolsOpened = false;
      wc.openDevToolsCalls = [];
      wc.closeDevToolsCalls = 0;
      wc.inspectElementCalls = [];
      wc.devToolsWebContents = null;
      wc.isDevToolsOpened = () => wc._devToolsOpened;
      wc.openDevTools = (opts) => {
        wc.openDevToolsCalls.push(opts);
        wc._devToolsOpened = true;
        const dtWc = new EventEmitter();
        dtWc._destroyed = false;
        dtWc.focused = 0;
        dtWc.isDestroyed = () => dtWc._destroyed;
        dtWc.focus = () => {
          dtWc.focused += 1;
        };
        wc.devToolsWebContents = dtWc;
        wc.emit("devtools-opened");
      };
      wc.closeDevTools = () => {
        wc.closeDevToolsCalls += 1;
        wc._devToolsOpened = false;
        if (wc.devToolsWebContents) {
          wc.devToolsWebContents._destroyed = true;
        }
        wc.devToolsWebContents = null;
        wc.emit("devtools-closed");
      };
      wc.inspectElement = (x, y) => {
        wc.inspectElementCalls.push({ x, y });
      };
      wc.close = () => {
        wc._destroyed = true;
      };
      wc.debugger = {
        _attached: false,
        isAttached: () => wc.debugger._attached,
        attach: () => {
          wc.debugger._attached = true;
        },
        detach: () => {
          wc.debugger._attached = false;
        },
        sendCommand: async (method, params) => {
          wc.cdpCommands.push({ method, params });
          return {};
        },
      };
      this.webContents = wc;
    }

    setBounds(bounds) {
      this.bounds = bounds;
    }
  }

  return { mainWindow, sessionModule, MockWebContentsView, attachedViews, sentMessages, sessions };
}

test("WorkspaceManager enforces per-profile proxy, scoped login auth, CDP order, viewport visibility, and error page", async () => {
  const harness = createMockElectronHarness();
  const released = [];
  const mockSidecar = {
    async prepareProfileSession(profileId, { allowIpDrift }) {
      if (profileId === "drift-profile" && !allowIpDrift) {
        return {
          ok: false,
          status: 409,
          code: "exit_ip_drift",
          message: "Exit IP changed",
          details: [{ previous_ip: "1.1.1.1", current_ip: "2.2.2.2", country_changed: true }],
        };
      }
      return {
        ok: true,
        data: {
          profile_id: profileId,
          status: "ready",
          proxy: {
            server: "http://127.0.0.1:41234",
            host: "127.0.0.1",
            port: 41234,
            username: "prism-u",
            password: "prism-secret-password",
          },
          exit_ip: "45.77.10.22",
          exit_country: "US",
          exit_city: "Los Angeles",
          isolation: {
            os: "macos",
            timezone: "America/Los_Angeles",
            languages: ["en-US", "en"],
            webrtc_policy: "block",
            canvas_policy: "stable_hardware",
            fingerprint_hash: "deadbeef1234",
            pinned_fingerprint: {
              platform: "MacIntel",
              hardware_concurrency: 8,
              device_memory: 8,
              canvas_seed: "seed-1",
              audio_seed: "seed-2",
              webgl_seed: "seed-3",
            },
          },
        },
      };
    },
    async releaseProfileSession(profileId) {
      released.push(profileId);
      return { ok: true };
    },
  };

  const mgr = new WorkspaceManager({
    mainWindow: harness.mainWindow,
    sidecar: mockSidecar,
    userDataDir: "",
    sessionModule: harness.sessionModule,
    WebContentsViewClass: harness.MockWebContentsView,
    chromiumVersion: "135.0.7049.115",
  });

  // 1. 409 exit_ip_drift flows through cleanly without opening workspace
  const driftRes = await mgr.openProfile("drift-profile");
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.status, 409);
  assert.equal(driftRes.code, "exit_ip_drift");
  assert.equal(mgr.listWorkspaces().length, 0);

  // 2. Opening profile configures partition, fail-closed proxy, CDP, and zero preload
  mgr.setViewportBounds({ x: 240, y: 96, width: 1100, height: 780 });
  const openRes = await mgr.openProfile("prof-1");
  assert.equal(openRes.ok, true);
  assert.equal(openRes.workspace.profileId, "prof-1");
  assert.equal(openRes.workspace.proxyPort, 41234);
  assert.equal(harness.attachedViews.length, 1);

  const ses = harness.sessions.get(partitionNameForProfile("prof-1"));
  assert.deepEqual(ses.proxyConfig, {
    mode: "fixed_servers",
    proxyRules: "http://127.0.0.1:41234",
    proxyBypassRules: "<-loopback>",
  });

  const view = harness.attachedViews[0];
  assert.equal(view.options.webPreferences.preload, undefined);
  assert.equal(view.options.webPreferences.sandbox, true);
  assert.equal(view.options.webPreferences.contextIsolation, true);
  assert.equal(view.options.webPreferences.nodeIntegration, false);
  assert.deepEqual(view.bounds, { x: 240, y: 96, width: 1100, height: 780 });
  assert.equal(view.webContents.cdpCommands.length, 6);

  // 3. Login auth ONLY answers for matching 127.0.0.1:<proxyPort> proxy
  let authProvided = null;
  view.webContents.emit(
    "login",
    { preventDefault() {} },
    {},
    { isProxy: true, host: "evil.com", port: 41234 },
    (u, p) => {
      authProvided = [u, p];
    }
  );
  assert.equal(authProvided, null);

  view.webContents.emit(
    "login",
    { preventDefault() {} },
    {},
    { isProxy: true, host: "127.0.0.1", port: 41234 },
    (u, p) => {
      authProvided = [u, p];
    }
  );
  assert.deepEqual(authProvided, ["prism-u", "prism-secret-password"]);

  // 4. Viewport visibility hides/restores native view cleanly without closing tabs
  mgr.setViewportVisible(false);
  assert.equal(harness.attachedViews.length, 0);
  assert.equal(mgr.listWorkspaces().length, 1);

  mgr.setViewportVisible(true);
  assert.equal(harness.attachedViews.length, 1);

  // 5. did-fail-load loads white-label error page (and ignores -3 ERR_ABORTED)
  const countBefore = view.webContents.loadedUrls.length;
  view.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
  assert.equal(view.webContents.loadedUrls.length, countBefore);

  view.webContents.emit(
    "did-fail-load",
    {},
    -130,
    "ERR_PROXY_CONNECTION_FAILED",
    "https://example.com/",
    true
  );
  assert.equal(view.webContents.loadedUrls.length, countBefore + 1);
  assert.ok(view.webContents.loadedUrls.at(-1).startsWith("data:text/html;charset=utf-8,"));
  const tabId = openRes.workspace.activeTabId;
  mgr.reload("prof-1", tabId);
  assert.equal(view.webContents.loadedUrls.at(-1), "https://example.com/");

  // 6. window.open is denied and spawns a new tab inside the same profile
  const openAction = view.webContents.windowOpenHandler({ url: "https://whoer.net/" });
  assert.deepEqual(openAction, { action: "deny" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mgr.listWorkspaces()[0].tabs.length, 2);

  // 7. Cookie import/export round-trip
  const imported = await mgr.importCookies(
    "prof-1",
    [
      {
        name: "sid",
        value: "xyz",
        domain: ".example.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
        expires: 1900000000,
      },
    ],
    "replace"
  );
  assert.deepEqual(imported, { imported: 1, skipped: 0 });
  const exported = await mgr.exportCookies("prof-1");
  assert.equal(exported.length, 1);
  assert.equal(exported[0].name, "sid");

  // 8. Closing profile detaches view and releases sidecar lease
  await mgr.closeProfile("prof-1");
  assert.equal(harness.attachedViews.length, 0);
  assert.equal(mgr.listWorkspaces().length, 0);
  assert.deepEqual(released, ["prof-1"]);
});

test("WorkspaceManager supports detached DevTools via F12 / Cmd+Opt+I / Ctrl+Shift+I, context menu inspect, and IPC toggle", async () => {
  assert.equal(isTabDevToolsShortcut({ type: "keyDown", key: "F12" }), true);
  assert.equal(isTabDevToolsShortcut({ type: "keyUp", key: "F12" }), false);
  assert.equal(isTabDevToolsShortcut({ type: "keyDown", key: "F12", isAutoRepeat: true }), false);
  assert.equal(isTabDevToolsShortcut({ type: "keyDown", key: "F12", control: true }), false);
  assert.equal(
    isTabDevToolsShortcut({ type: "keyDown", key: "Dead", code: "KeyI", meta: true, alt: true }),
    true
  );
  assert.equal(
    isTabDevToolsShortcut({ type: "keyDown", key: "∆", code: "KeyJ", meta: true, alt: true }),
    true
  );
  assert.equal(
    isTabDevToolsShortcut({ type: "keyDown", key: "I", control: true, shift: true }),
    true
  );
  assert.equal(
    isTabDevToolsShortcut({ type: "keyDown", key: "j", control: true, shift: true }),
    true
  );
  assert.equal(isTabDevToolsShortcut({ type: "keyDown", key: "i" }), false);
  assert.equal(isTabDevToolsShortcut({ type: "keyDown", key: "c", meta: true }), false);

  const harness = createMockElectronHarness();
  const builtMenus = [];
  const clipboardWrites = [];
  const mockMenu = {
    buildFromTemplate(template) {
      const entry = { template, popped: 0 };
      builtMenus.push(entry);
      return {
        popup() {
          entry.popped += 1;
        },
      };
    },
  };
  const mockClipboard = {
    writeText(text) {
      clipboardWrites.push(text);
    },
  };
  const mockSidecar = {
    async prepareProfileSession(profileId) {
      return {
        ok: true,
        data: {
          profile_id: profileId,
          status: "ready",
          proxy: null,
          exit_ip: null,
          exit_country: null,
          exit_city: null,
          isolation: { os: "macos", timezone: "America/Los_Angeles", languages: ["en-US"] },
        },
      };
    },
    async releaseProfileSession() {
      return { ok: true };
    },
  };

  const mgr = new WorkspaceManager({
    mainWindow: harness.mainWindow,
    sidecar: mockSidecar,
    userDataDir: "",
    sessionModule: harness.sessionModule,
    WebContentsViewClass: harness.MockWebContentsView,
    menuModule: mockMenu,
    clipboardModule: mockClipboard,
    chromiumVersion: "135.0.7049.115",
  });

  mgr.setViewportBounds({ x: 0, y: 80, width: 1000, height: 700 });
  const openRes = await mgr.openProfile("prof-dt");
  assert.equal(openRes.ok, true);
  const tabId = openRes.workspace.activeTabId;
  const view = harness.attachedViews[0];
  const wc = view.webContents;

  // 1. Pressing F12 inside tab opens detached DevTools and updates serialized state
  let prevented = false;
  wc.emit(
    "before-input-event",
    {
      preventDefault() {
        prevented = true;
      },
    },
    { type: "keyDown", key: "F12", code: "F12" }
  );
  assert.equal(prevented, true);
  assert.deepEqual(wc.openDevToolsCalls, [{ mode: "detach", activate: true }]);
  assert.equal(mgr.listWorkspaces()[0].tabs[0].devToolsOpened, true);

  // 2. Pressing F12 inside the detached DevTools window closes it cleanly
  let dtPrevented = false;
  wc.devToolsWebContents.emit(
    "before-input-event",
    {
      preventDefault() {
        dtPrevented = true;
      },
    },
    { type: "keyDown", key: "F12", code: "F12" }
  );
  assert.equal(dtPrevented, true);
  assert.equal(wc.closeDevToolsCalls, 1);
  assert.equal(mgr.listWorkspaces()[0].tabs[0].devToolsOpened, false);

  // 3. toggleActiveTabDevTools respects viewport visibility
  mgr.setViewportVisible(false);
  assert.deepEqual(mgr.toggleActiveTabDevTools(), { open: false, handled: false });
  mgr.setViewportVisible(true);
  assert.deepEqual(mgr.toggleActiveTabDevTools(), { open: true, handled: true });
  assert.equal(wc.openDevToolsCalls.length, 2);
  assert.deepEqual(mgr.toggleDevTools("prof-dt", tabId), { open: false });
  assert.equal(wc.closeDevToolsCalls, 2);

  // 4. Right-click context menu provides link actions + "检查" inspect element in detached DevTools
  wc.emit("context-menu", {}, { x: 120, y: 240, linkURL: "https://example.com/docs" });
  assert.equal(builtMenus.length, 1);
  assert.equal(builtMenus[0].popped, 1);
  const copyLinkItem = builtMenus[0].template.find((item) => item.label === "复制链接地址");
  assert.ok(copyLinkItem);
  copyLinkItem.click();
  assert.deepEqual(clipboardWrites, ["https://example.com/docs"]);

  const inspectItem = builtMenus[0].template.find((item) => item.label === "检查");
  assert.ok(inspectItem);
  inspectItem.click();
  assert.equal(wc.openDevToolsCalls.length, 3);
  assert.deepEqual(wc.inspectElementCalls, [{ x: 120, y: 240 }]);

  // 5. Closing profile closes detached DevTools before destroying tab webContents
  await mgr.closeProfile("prof-dt");
  assert.equal(wc.closeDevToolsCalls, 3);
});

test("main.js allows direct DNS and disables speculative lookups, and electron-builder.yml matches packaging spec", () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
  assert.ok(mainSrc.includes('appendSwitch("disable-quic")'));
  assert.ok(mainSrc.includes('"force-webrtc-ip-handling-policy", "disable_non_proxied_udp"'));
  assert.ok(mainSrc.includes("AsyncDns,DnsOverHttps,WebRtcHideLocalIpsWithMdns"));
  assert.ok(!mainSrc.includes('appendSwitch("host-resolver-rules"'));
  assert.ok(mainSrc.includes('appendSwitch("blink-settings", "dnsPrefetchingEnabled=false")'));
  assert.ok(mainSrc.includes('handleTrusted("prism:toggle-devtools"'));
  assert.ok(mainSrc.includes("isTabDevToolsShortcut"));
  assert.ok(mainSrc.includes("网页开发者工具"));

  const builderYml = fs.readFileSync(path.join(__dirname, "..", "electron-builder.yml"), "utf8");
  assert.ok(builderYml.includes("appId: com.prismbrowser.desktop"));
  assert.ok(builderYml.includes("productName: 棱镜浏览器"));
  assert.ok(builderYml.includes("output: ../dist"));
  assert.ok(builderYml.includes("../build/prism-backend"));
  assert.ok(builderYml.includes("identity: null"));
  assert.ok(builderYml.includes("prism-browser-macos-${arch}.dmg"));
  assert.ok(builderYml.includes("prism-browser-windows-${arch}-setup.exe"));
  assert.ok(builderYml.includes("oneClick: false"));
  assert.ok(builderYml.includes("allowToChangeInstallationDirectory: true"));
});

test("WorkspaceManager supports external kernel launches and multi-tab startup_urls", async () => {
  const harness = createMockElectronHarness();
  const mockSidecar = {
    async prepareProfileSession(profileId) {
      if (profileId === "prof-ext") {
        return {
          ok: true,
          data: {
            profile_id: profileId,
            status: "running",
            launch_mode: "external",
            process_id: 98765,
            kernel: {
              id: "camoufox-158",
              family: "firefox",
              brand: "camoufox",
              version: "158",
              launch_mode: "external",
            },
            exit_ip: "198.51.100.7",
            exit_country: "US",
            exit_city: "Seattle",
            isolation: {
              os: "windows",
              kernel_family: "firefox",
              kernel_brand: "camoufox",
              kernel_version: "158",
            },
          },
        };
      }
      return {
        ok: true,
        data: {
          profile_id: profileId,
          status: "ready",
          launch_mode: "embedded",
          proxy: null,
          exit_ip: null,
          exit_country: null,
          exit_city: null,
          startup_urls: ["https://example.com/", "https://whoer.net/"],
          isolation: {
            os: "windows",
            kernel_family: "chromium",
            kernel_brand: "edge",
            kernel_version: 134,
            timezone: "America/New_York",
            languages: ["en-US", "en"],
          },
        },
      };
    },
    async releaseProfileSession() {
      return { ok: true };
    },
  };

  const mgr = new WorkspaceManager({
    mainWindow: harness.mainWindow,
    sidecar: mockSidecar,
    userDataDir: "",
    sessionModule: harness.sessionModule,
    WebContentsViewClass: harness.MockWebContentsView,
    chromiumVersion: "135.0.7049.115",
  });

  // 1. External kernel returns external metadata and does not attach an embedded WebContentsView
  const extRes = await mgr.openProfile("prof-ext");
  assert.equal(extRes.ok, true);
  assert.equal(extRes.external, true);
  assert.equal(extRes.launchMode, "external");
  assert.equal(extRes.processId, 98765);
  assert.equal(extRes.kernel.brand, "camoufox");
  assert.equal(harness.attachedViews.length, 0);
  assert.equal(mgr.listWorkspaces().length, 0);

  // 2. Embedded kernel opens all startup_urls as tabs and exposes kernel/os metadata
  const embRes = await mgr.openProfile("prof-startup");
  assert.equal(embRes.ok, true);
  assert.equal(embRes.workspace.os, "windows");
  assert.equal(embRes.workspace.kernelFamily, "chromium");
  assert.equal(embRes.workspace.kernelBrand, "edge");
  assert.equal(embRes.workspace.kernelVersion, 135); // actual runtime, not saved 134
  assert.equal(embRes.workspace.tabs.length, 2);
  assert.equal(embRes.workspace.tabs[0].url, "https://example.com/");
  assert.equal(embRes.workspace.tabs[1].url, "https://whoer.net/");
  const directSession = harness.sessions.get(partitionNameForProfile("prof-startup"));
  assert.deepEqual(directSession.proxyConfig, { mode: "system" });
  assert.equal(directSession.closedConnections, 1);

  await mgr.closeProfile("prof-startup");
});

test("native Chrome launches never create an Electron partition or inject fingerprint overrides", async () => {
  const harness = createMockElectronHarness();
  const manager = new WorkspaceManager({
    mainWindow: harness.mainWindow,
    userDataDir: "",
    sessionModule: harness.sessionModule,
    WebContentsViewClass: harness.MockWebContentsView,
    chromiumVersion: "134.0.6998.205",
    sidecar: {
      async prepareProfileSession() {
        return { ok: true, data: {
          launch_mode: "external",
          process_id: 1234,
          kernel: { id: "system:chrome", family: "chromium", brand: "chrome", version: "136.0.1.2" },
          isolation: { kernel_version: 999, pinned_fingerprint: { user_agent: "spoofed" } },
        } };
      },
    },
  });
  const result = await manager.openProfile("native-chrome");
  assert.equal(result.ok, true);
  assert.equal(result.external, true);
  assert.equal(result.kernel.version, "136.0.1.2");
  assert.equal(harness.sessions.size, 0, "No embedded cookie partition or header hooks");
  assert.equal(harness.attachedViews.length, 0);
  assert.deepEqual(manager.listWorkspaces(), []);
});

test("an incomplete proxy descriptor releases the session without opening a direct window", async () => {
  const harness = createMockElectronHarness();
  const released = [];
  const mgr = new WorkspaceManager({
    mainWindow: harness.mainWindow,
    sessionModule: harness.sessionModule,
    WebContentsViewClass: harness.MockWebContentsView,
    sidecar: {
      async prepareProfileSession() {
        return { ok: true, data: { proxy: {} } };
      },
      async releaseProfileSession(id) { released.push(id); },
    },
  });
  const result = await mgr.openProfile("bad-proxy");
  assert.equal(result.ok, false);
  assert.equal(harness.sessions.get(partitionNameForProfile("bad-proxy")).proxyConfig, null);
  assert.deepEqual(mgr.listWorkspaces(), []);
  assert.deepEqual(released, ["bad-proxy"]);
});
