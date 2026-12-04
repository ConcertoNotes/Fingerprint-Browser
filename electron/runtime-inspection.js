"use strict";

// Fixed, read-only probe. Never interpolate page text, URLs, cookies or user input.
// This observes the current document; it is not an attestation of the underlying device.
const PROBE_SOURCE = `(() => {
  const read = (fn) => { try { return fn(); } catch (_) { return null; } };
  const text = (value) => typeof value === "string" ? value.slice(0, 1024) : null;
  const number = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
  const languages = read(() => Array.from(navigator.languages).slice(0, 16).map(text));
  const gpu = read(() => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl");
    if (!gl) return null;
    try {
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      return debug ? {
        vendor: text(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)),
        renderer: text(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)),
      } : null;
    } finally {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  });
  const canvasStable = read(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 200; canvas.height = 48;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#274060"; ctx.fillRect(0, 0, 200, 48);
    ctx.fillStyle = "#ffffff"; ctx.fillText("Profile runtime check", 8, 26);
    return canvas.toDataURL() === canvas.toDataURL();
  });
  return {
    userAgent: read(() => text(navigator.userAgent)),
    platform: read(() => text(navigator.platform)),
    languages,
    timezone: read(() => text(Intl.DateTimeFormat().resolvedOptions().timeZone)),
    hardwareConcurrency: read(() => number(navigator.hardwareConcurrency)),
    deviceMemory: read(() => number(navigator.deviceMemory)),
    screenWidth: read(() => number(screen.width)),
    screenHeight: read(() => number(screen.height)),
    devicePixelRatio: read(() => number(window.devicePixelRatio)),
    webglVendor: gpu?.vendor ?? null,
    webglRenderer: gpu?.renderer ?? null,
    canvasStable,
    webRtcBlocked: read(() => typeof window.RTCPeerConnection === "undefined"),
  };
})()`;

function displayValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.slice(0, 1024);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.slice(0, 16).filter(v => typeof v === "string").map(v => v.slice(0, 128)).join(", ");
  }
  return null;
}

function compareRuntimeFingerprint(identity, observed = {}) {
  const expected = [
    ["userAgent", "User-Agent", identity.userAgent],
    ["platform", "Navigator platform", identity.navigatorPlatform],
    ["languages", "Browser language", identity.languages],
    ["timezone", "Timezone", identity.timezone],
    ["hardwareConcurrency", "CPU cores", identity.hardwareConcurrency],
    ["deviceMemory", "Memory (GB)", identity.deviceMemory],
    ["screenWidth", "Screen width", identity.screen.width],
    ["screenHeight", "Screen height", identity.screen.height],
    ["devicePixelRatio", "Device pixel ratio", identity.screen.devicePixelRatio],
  ];
  if (identity.webglPolicy !== "off") {
    expected.push(
      ["webglVendor", "WebGL vendor", identity.webgl.vendor],
      ["webglRenderer", "WebGL renderer", identity.webgl.renderer]
    );
  }
  if (identity.canvasPolicy !== "off") expected.push(["canvasStable", "Stable canvas reads", true]);
  if (identity.webrtcPolicy === "block") expected.push(["webRtcBlocked", "WebRTC blocked", true]);

  return expected.map(([key, label, value]) => {
    const actual = displayValue(observed && observed[key]);
    const configured = displayValue(value);
    return {
      key, label, expected: configured, observed: actual,
      status: actual === null ? "unavailable" : actual === configured ? "match" : "mismatch",
    };
  });
}

async function inspectRuntimeFingerprint(webContents, identity, timeoutMs = 5000) {
  if (webContents.isDestroyed() || !/^https?:\/\//i.test(webContents.getURL())) {
    throw new Error("Open a website in this tab before checking its fingerprint.");
  }
  const initialUrl = webContents.getURL();
  let navigated = false;
  const onNavigate = (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) navigated = true;
  };
  webContents.on("did-start-navigation", onNavigate);
  let timeout;
  try {
    const observed = await Promise.race([
      webContents.executeJavaScript(PROBE_SOURCE),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("The page did not respond to the fingerprint check.")), timeoutMs);
      }),
    ]);
    if (webContents.isDestroyed() || navigated || webContents.getURL() !== initialUrl) {
      throw new Error("The page changed during the check. Run it again after loading finishes.");
    }
    return {
      checkedAt: new Date().toISOString(),
      chromiumVersion: identity.fullChromeVersion,
      debuggerAttached: webContents.debugger.isAttached(),
      checks: compareRuntimeFingerprint(identity, observed),
    };
  } finally {
    clearTimeout(timeout);
    webContents.removeListener("did-start-navigation", onNavigate);
  }
}

module.exports = { PROBE_SOURCE, compareRuntimeFingerprint, inspectRuntimeFingerprint };
