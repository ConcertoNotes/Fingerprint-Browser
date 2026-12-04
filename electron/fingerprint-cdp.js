"use strict";

const DEFAULT_TIMEZONE = "America/Los_Angeles";
const DEFAULT_LANGUAGES = ["en-US", "en"];

function normalizeFullChromeVersion(chromiumVersion) {
  const raw = String(chromiumVersion || "").trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(raw)) {
    throw new Error("无法确定内置 Chromium 的真实版本，请重新启动桌面应用。");
  }
  return raw;
}

function normalizeOsFamily(osHint, platformHint) {
  const raw = `${osHint || ""} ${platformHint || ""}`.toLowerCase();
  if (raw.includes("win")) {
    return "windows";
  }
  if (raw.includes("linux") || raw.includes("x11")) {
    return "linux";
  }
  return "macos";
}

function osDefaults(osFamily) {
  if (osFamily === "windows") {
    return {
      navigatorPlatform: "Win32",
      chPlatform: "Windows",
      platformVersion: "15.0.0",
      architecture: "x86",
      bitness: "64",
      uaPlatformToken: "Windows NT 10.0; Win64; x64",
      webglVendor: "Google Inc. (NVIDIA)",
      webglRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    };
  }
  if (osFamily === "linux") {
    return {
      navigatorPlatform: "Linux x86_64",
      chPlatform: "Linux",
      platformVersion: "6.6.0",
      architecture: "x86",
      bitness: "64",
      uaPlatformToken: "X11; Linux x86_64",
      webglVendor: "Google Inc. (AMD)",
      webglRenderer: "ANGLE (AMD, AMD Radeon RX 6700 XT (radeonsi, navi22, LLVM 17.0.6, DRM 3.57), OpenGL 4.6)",
    };
  }
  return {
    navigatorPlatform: "MacIntel",
    chPlatform: "macOS",
    platformVersion: "14.6.1",
    architecture: "arm",
    bitness: "64",
    uaPlatformToken: "Macintosh; Intel Mac OS X 10_15_7",
    webglVendor: "Google Inc. (Apple)",
    webglRenderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
  };
}

function mapChPlatform(osFamily, rawPlatform) {
  const lower = String(rawPlatform || "").toLowerCase();
  if (lower === "macos" || lower === "darwin" || lower === "macintel") {
    return "macOS";
  }
  if (lower === "windows" || lower === "win32" || lower === "win64") {
    return "Windows";
  }
  if (lower === "linux" || lower.startsWith("linux")) {
    return "Linux";
  }
  return osDefaults(osFamily).chPlatform;
}

function mapNavigatorPlatform(osFamily, rawPlatform) {
  const lower = String(rawPlatform || "").toLowerCase();
  if (lower === "macintel" || lower === "macos" || lower === "darwin") {
    return "MacIntel";
  }
  if (lower === "win32" || lower === "windows" || lower === "win64") {
    return "Win32";
  }
  if (lower.startsWith("linux")) {
    return "Linux x86_64";
  }
  return osDefaults(osFamily).navigatorPlatform;
}

function sanitizeChromeUserAgent(rawUa, osFamily, chromeMajor, kernelBrand = "chrome") {
  const defaults = osDefaults(osFamily);
  const baseChrome = `Mozilla/5.0 (${defaults.uaPlatformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`;
  const fallback =
    kernelBrand === "edge" ? `${baseChrome} Edg/${chromeMajor}.0.0.0` : baseChrome;
  if (typeof rawUa !== "string" || !rawUa.trim()) {
    return fallback;
  }

  // Strip any Electron, Prism, Camoufox, HeadlessChrome or Chromium wrapper tokens.
  let cleaned = rawUa
    .replace(/\s+(?:Electron|Prism|PrismBrowser|Camoufox|HeadlessChrome)\/[^\s)]+/gi, "")
    .replace(/HeadlessChrome\//gi, "Chrome/")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!/Chrome\/\d+/i.test(cleaned)) {
    return fallback;
  }

  // Align UA Chrome/Edge version to resolved target major.
  cleaned = cleaned.replace(/Chrome\/\d+(?:\.\d+){0,3}/i, `Chrome/${chromeMajor}.0.0.0`);
  if (kernelBrand === "edge") {
    if (/Edg\/\d+/i.test(cleaned)) {
      cleaned = cleaned.replace(/Edg\/\d+(?:\.\d+){0,3}/i, `Edg/${chromeMajor}.0.0.0`);
    } else {
      cleaned = `${cleaned} Edg/${chromeMajor}.0.0.0`;
    }
  } else {
    cleaned = cleaned.replace(/\s+Edg\/\d+(?:\.\d+){0,3}/gi, "");
  }
  return cleaned;
}

function buildAcceptLanguage(languages) {
  const list = Array.isArray(languages) && languages.length > 0
    ? languages.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : DEFAULT_LANGUAGES;
  if (list.length === 0) {
    return "en-US,en;q=0.9";
  }
  const unique = [...new Set(list)];
  return unique
    .map((lang, idx) => {
      if (idx === 0) {
        return lang;
      }
      const q = Math.max(0.1, Number((1 - idx * 0.1).toFixed(1)));
      return `${lang};q=${q}`;
    })
    .join(",");
}

function greaseBrandForMajor(major) {
  // Deterministic Chromium GREASE brand consistent with modern Chrome releases.
  const greaseTable = [
    { brand: "Not(A:Brand", version: "99" },
    { brand: "Not/A)Brand", version: "8" },
    { brand: "Not:A-Brand", version: "24" },
    { brand: "Not;A=Brand", version: "99" },
  ];
  return greaseTable[Math.abs(Number(major) || 0) % greaseTable.length];
}

/**
 * Synthesize a complete, self-consistent Chrome identity (UA, Client Hints, locale,
 * hardware, screen, WebGL, seeds) from the backend isolation payload and live Chromium version.
 */
function buildChromeIdentity(isolation = {}, chromiumVersion = process.versions.chrome) {
  const iso = isolation && typeof isolation === "object" ? isolation : {};
  const pinned =
    iso.pinned_fingerprint && typeof iso.pinned_fingerprint === "object"
      ? iso.pinned_fingerprint
      : {};

  // A saved profile may request a different version, but CDP cannot replace
  // Electron's engine. Always report the real runtime in both UA and Client Hints.
  const fullChromeVersion = normalizeFullChromeVersion(chromiumVersion);
  const chromeMajor = Number(fullChromeVersion.split(".")[0]);

  const kernelBrand =
    String(iso.kernel_brand || pinned.kernel_brand || "chrome").toLowerCase() === "edge"
      ? "edge"
      : "chrome";
  const osFamily = normalizeOsFamily(iso.os, pinned.platform);
  const defaults = osDefaults(osFamily);

  const userAgent = sanitizeChromeUserAgent(
    pinned.user_agent,
    osFamily,
    chromeMajor,
    kernelBrand
  );
  const navigatorPlatform = mapNavigatorPlatform(osFamily, pinned.platform);
  const chPlatform = mapChPlatform(osFamily, pinned.platform);
  const platformVersion = String(
    iso.os_version || pinned.platform_version || defaults.platformVersion
  );
  const architecture = String(
    iso.architecture || pinned.architecture || defaults.architecture
  );
  const bitness = String(pinned.bitness || defaults.bitness);
  const model = String(pinned.model || "");
  const mobile = Boolean(pinned.mobile ?? false);

  const languages =
    Array.isArray(iso.languages) && iso.languages.length > 0
      ? iso.languages.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
      : [...DEFAULT_LANGUAGES];
  const primaryLocale = languages[0] || "en-US";
  const acceptLanguage = buildAcceptLanguage(languages);
  const timezone =
    typeof iso.timezone === "string" && iso.timezone.trim()
      ? iso.timezone.trim()
      : DEFAULT_TIMEZONE;

  const grease = greaseBrandForMajor(chromeMajor);
  const primaryBrandName = kernelBrand === "edge" ? "Microsoft Edge" : "Google Chrome";
  const brands = [
    { brand: primaryBrandName, version: String(chromeMajor) },
    { brand: grease.brand, version: grease.version },
    { brand: "Chromium", version: String(chromeMajor) },
  ];
  const fullVersionList = [
    { brand: primaryBrandName, version: fullChromeVersion },
    { brand: grease.brand, version: `${grease.version}.0.0.0` },
    { brand: "Chromium", version: fullChromeVersion },
  ];

  const userAgentMetadata = {
    brands,
    fullVersionList,
    fullVersion: fullChromeVersion,
    platform: chPlatform,
    platformVersion,
    architecture,
    model,
    mobile,
    bitness,
    wow64: false,
  };

  const hardwareConcurrency = Math.max(
    2,
    Math.min(32, Number(pinned.hardware_concurrency) || 8)
  );
  const allowedDeviceMemory = [2, 4, 8];
  const rawMemory = Number(pinned.device_memory) || 8;
  const deviceMemory = allowedDeviceMemory.reduce((best, cand) =>
    Math.abs(cand - rawMemory) < Math.abs(best - rawMemory) ? cand : best
  );

  const screenWidth = Math.max(800, Number(pinned.screen_width) || 1440);
  const screenHeight = Math.max(600, Number(pinned.screen_height) || 900);
  const availWidth = Math.max(800, Math.min(screenWidth, Number(pinned.avail_width) || screenWidth));
  const availHeight = Math.max(
    540,
    Math.min(screenHeight, Number(pinned.avail_height) || screenHeight - 40)
  );
  const colorDepth = Number(pinned.color_depth) || 24;
  const devicePixelRatio = Number(pinned.device_pixel_ratio) || (osFamily === "macos" ? 2 : 1);

  const webglVendor = String(pinned.webgl_vendor || defaults.webglVendor);
  const webglRenderer = String(pinned.webgl_renderer || defaults.webglRenderer);
  const webrtcPolicy = String(iso.webrtc_policy || "block").toLowerCase();
  const canvasPolicy = String(iso.canvas_policy || "stable_hardware").toLowerCase();
  const webglPolicy = String(iso.webgl_policy || "stable_hardware").toLowerCase();
  const audioPolicy = String(iso.audio_policy || "stable_hardware").toLowerCase();
  const clientRectsPolicy = String(iso.client_rects_policy || "stable_hardware").toLowerCase();
  const sessionNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const rawCanvasSeed = String(pinned.canvas_seed || iso.fingerprint_hash || "prism-default-canvas");
  const rawAudioSeed = String(pinned.audio_seed || iso.fingerprint_hash || "prism-default-audio");
  const rawWebglSeed = String(pinned.webgl_seed || iso.fingerprint_hash || "prism-default-webgl");
  const rawRectsSeed = String(
    pinned.client_rects_seed || iso.fingerprint_hash || "prism-default-rects"
  );
  const canvasSeed = canvasPolicy === "session_noise" ? `${rawCanvasSeed}:${sessionNonce}` : rawCanvasSeed;
  const audioSeed = audioPolicy === "session_noise" ? `${rawAudioSeed}:${sessionNonce}` : rawAudioSeed;
  const webglSeed = webglPolicy === "session_noise" ? `${rawWebglSeed}:${sessionNonce}` : rawWebglSeed;
  const clientRectsSeed =
    clientRectsPolicy === "session_noise" ? `${rawRectsSeed}:${sessionNonce}` : rawRectsSeed;
  const fontsPolicy = String(iso.fonts_policy || "os_preset").toLowerCase();
  const mediaDevicesPolicy = String(iso.media_devices_policy || "spoof").toLowerCase();
  const speechVoicesPolicy = String(iso.speech_voices_policy || "os_preset").toLowerCase();
  const geolocationMode = String(iso.geolocation_mode || "follow_exit").toLowerCase();
  const rawGeo = iso.geolocation && typeof iso.geolocation === "object" ? iso.geolocation : null;
  const geolocation =
    rawGeo &&
    Number.isFinite(Number(rawGeo.latitude)) &&
    Number.isFinite(Number(rawGeo.longitude))
      ? {
          latitude: Number(rawGeo.latitude),
          longitude: Number(rawGeo.longitude),
          accuracy: Number.isFinite(Number(rawGeo.accuracy)) ? Number(rawGeo.accuracy) : 35,
        }
      : null;
  const doNotTrack = String(iso.do_not_track || "default").toLowerCase();
  const portScanProtection = iso.port_scan_protection !== false;
  const portScanAllowlist = Array.isArray(iso.port_scan_allowlist)
    ? iso.port_scan_allowlist
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
    : [];
  const fonts = Array.isArray(pinned.fonts) ? pinned.fonts.filter((f) => typeof f === "string") : [];
  const rawMedia =
    pinned.media_devices && typeof pinned.media_devices === "object"
      ? pinned.media_devices
      : { audioinput: 1, audiooutput: 2, videoinput: 1 };
  const mediaDevices = {
    audioinput: Math.max(0, Math.min(4, Number(rawMedia.audioinput ?? 1) || 0)),
    audiooutput: Math.max(0, Math.min(4, Number(rawMedia.audiooutput ?? 2) || 0)),
    videoinput: Math.max(0, Math.min(4, Number(rawMedia.videoinput ?? 1) || 0)),
  };

  return {
    osFamily,
    kernelBrand,
    chromeMajor,
    fullChromeVersion,
    userAgent,
    navigatorPlatform,
    userAgentMetadata,
    timezone,
    locale: primaryLocale,
    languages,
    acceptLanguage,
    hardwareConcurrency,
    deviceMemory,
    screen: {
      width: screenWidth,
      height: screenHeight,
      availWidth,
      availHeight,
      colorDepth,
      pixelDepth: colorDepth,
      devicePixelRatio,
    },
    webgl: {
      vendor: webglVendor,
      renderer: webglRenderer,
    },
    seeds: {
      canvas: canvasSeed,
      audio: audioSeed,
      webgl: webglSeed,
      clientRects: clientRectsSeed,
    },
    webrtcPolicy,
    canvasPolicy,
    webglPolicy,
    audioPolicy,
    clientRectsPolicy,
    fontsPolicy,
    mediaDevicesPolicy,
    speechVoicesPolicy,
    geolocationMode,
    geolocation,
    doNotTrack,
    portScanProtection,
    portScanAllowlist,
    mediaDevices,
    fonts,
    fingerprintHash: String(iso.fingerprint_hash || ""),
  };
}

/**
 * Build a self-contained deterministic main-world script evaluated before any page script
 * via CDP Page.addScriptToEvaluateOnNewDocument.
 */
function buildFingerprintInjectionScript(identity) {
  const cfg = {
    osFamily: identity.osFamily || "macos",
    languages: identity.languages,
    locale: identity.locale,
    navigatorPlatform: identity.navigatorPlatform,
    hardwareConcurrency: identity.hardwareConcurrency,
    deviceMemory: identity.deviceMemory,
    screen: identity.screen,
    webgl: identity.webgl,
    seeds: identity.seeds,
    webrtcPolicy: identity.webrtcPolicy,
    canvasPolicy: identity.canvasPolicy,
    webglPolicy: identity.webglPolicy || "stable_hardware",
    audioPolicy: identity.audioPolicy || "stable_hardware",
    clientRectsPolicy: identity.clientRectsPolicy || "stable_hardware",
    fontsPolicy: identity.fontsPolicy || "os_preset",
    fonts: Array.isArray(identity.fonts) ? identity.fonts : [],
    mediaDevicesPolicy: identity.mediaDevicesPolicy || "spoof",
    mediaDevices: identity.mediaDevices || { audioinput: 1, audiooutput: 2, videoinput: 1 },
    speechVoicesPolicy: identity.speechVoicesPolicy || "os_preset",
    geolocationMode: identity.geolocationMode || "follow_exit",
    doNotTrack: identity.doNotTrack || "default",
    portScanProtection: identity.portScanProtection !== false,
    portScanAllowlist: Array.isArray(identity.portScanAllowlist) ? identity.portScanAllowlist : [],
  };

  const serializedConfig = JSON.stringify(cfg).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

  return `(() => {
  "use strict";
  const CFG = ${serializedConfig};

  const nativeToStringMap = new WeakMap();
  const origFnToString = Function.prototype.toString;
  const markNative = (fn, name) => {
    if (typeof fn === "function") {
      nativeToStringMap.set(fn, "function " + (name || fn.name || "") + "() { [native code] }");
    }
    return fn;
  };
  try {
    const wrappedToString = function toString() {
      if (nativeToStringMap.has(this)) {
        return nativeToStringMap.get(this);
      }
      return origFnToString.call(this);
    };
    markNative(wrappedToString, "toString");
    Object.defineProperty(Function.prototype, "toString", {
      value: wrappedToString,
      writable: true,
      configurable: true,
    });
  } catch (_) {}

  const hashSeed = (str) => {
    let h = 2166136261 >>> 0;
    const s = String(str || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  };

  const makePrng = (seedInt) => {
    let a = (seedInt >>> 0) || 1;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  const defineGetter = (target, prop, value) => {
    if (!target) return;
    try {
      const getter = markNative(function () { return value; }, "get " + prop);
      Object.defineProperty(target, prop, {
        get: getter,
        set: undefined,
        enumerable: true,
        configurable: true,
      });
    } catch (_) {}
  };

  // 1. Navigator stealth & hardware consistency
  try {
    const navProto = typeof Navigator !== "undefined" ? Navigator.prototype : Object.getPrototypeOf(navigator);
    defineGetter(navProto, "webdriver", undefined);
    defineGetter(navProto, "deviceMemory", CFG.deviceMemory);
    defineGetter(navProto, "hardwareConcurrency", CFG.hardwareConcurrency);
    defineGetter(navProto, "platform", CFG.navigatorPlatform);
    const frozenLangs = Object.freeze([...CFG.languages]);
    defineGetter(navProto, "languages", frozenLangs);
    defineGetter(navProto, "language", CFG.languages[0] || "en-US");
    defineGetter(navProto, "maxTouchPoints", 0);
    if (CFG.doNotTrack === "on") {
      defineGetter(navProto, "doNotTrack", "1");
    } else if (CFG.doNotTrack === "off") {
      defineGetter(navProto, "doNotTrack", null);
    }
    Object.defineProperty(navProto, "getBattery", {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    if ("webdriver" in navigator) {
      try { delete navigator.webdriver; } catch (_) {}
    }
  } catch (_) {}

  // 2. Screen metrics consistency
  try {
    const screenProto = typeof Screen !== "undefined" ? Screen.prototype : Object.getPrototypeOf(window.screen);
    defineGetter(screenProto, "width", CFG.screen.width);
    defineGetter(screenProto, "height", CFG.screen.height);
    defineGetter(screenProto, "availWidth", CFG.screen.availWidth);
    defineGetter(screenProto, "availHeight", CFG.screen.availHeight);
    defineGetter(screenProto, "colorDepth", CFG.screen.colorDepth);
    defineGetter(screenProto, "pixelDepth", CFG.screen.pixelDepth);
    defineGetter(screenProto, "availLeft", 0);
    defineGetter(screenProto, "availTop", 0);
    if (typeof CFG.screen.devicePixelRatio === "number" && CFG.screen.devicePixelRatio > 0) {
      defineGetter(window, "devicePixelRatio", CFG.screen.devicePixelRatio);
    }
  } catch (_) {}

  // 3. Deterministic Canvas 2D pixel noise (stable per profile, unique across profiles)
  if (CFG.canvasPolicy !== "off") {
    const canvasSeedInt = hashSeed("canvas:" + CFG.seeds.canvas);

    const perturbPixels = (data, width, height, tag) => {
      if (!data || data.length < 4) return;
      const totalPixels = Math.floor(data.length / 4);
      const rand = makePrng((canvasSeedInt ^ hashSeed(width + "x" + height + ":" + tag)) >>> 0);
      const sampleCount = Math.min(24, Math.max(4, Math.floor(totalPixels / 64)));
      for (let i = 0; i < sampleCount; i++) {
        const pxIndex = Math.floor(rand() * totalPixels);
        const offset = pxIndex * 4;
        if (data[offset + 3] === 0) continue; // preserve fully transparent pixels
        const channel = Math.floor(rand() * 3); // R, G, or B
        const delta = rand() < 0.5 ? -1 : 1;
        const cur = data[offset + channel];
        data[offset + channel] = cur === 0 ? 1 : cur === 255 ? 254 : cur + delta;
      }
    };

    try {
      if (typeof CanvasRenderingContext2D !== "undefined") {
        const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
        const wrappedGetImageData = function getImageData(sx, sy, sw, sh, settings) {
          const img = settings !== undefined
            ? origGetImageData.call(this, sx, sy, sw, sh, settings)
            : origGetImageData.call(this, sx, sy, sw, sh);
          try {
            perturbPixels(img.data, img.width, img.height, sx + "," + sy);
          } catch (_) {}
          return img;
        };
        markNative(wrappedGetImageData, "getImageData");
        CanvasRenderingContext2D.prototype.getImageData = wrappedGetImageData;
      }

      if (typeof HTMLCanvasElement !== "undefined") {
        const twoDCanvases = new WeakSet();
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        if (typeof origGetContext === "function") {
          const wrappedGetContext = function getContext(type, ...rest) {
            if (type === "2d") {
              twoDCanvases.add(this);
            }
            return origGetContext.call(this, type, ...rest);
          };
          markNative(wrappedGetContext, "getContext");
          HTMLCanvasElement.prototype.getContext = wrappedGetContext;
        }

        const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        const origToBlob = HTMLCanvasElement.prototype.toBlob;

        const makePerturbedClone = (canvas) => {
          const w = canvas.width;
          const h = canvas.height;
          if (!w || !h || !twoDCanvases.has(canvas)) return null;
          // Clone so we never mutate the visible canvas and repeated exports stay identical.
          const clone = document.createElement("canvas");
          clone.width = w;
          clone.height = h;
          const cloneCtx = origGetContext.call(clone, "2d");
          if (!cloneCtx) return null;
          cloneCtx.drawImage(canvas, 0, 0);
          // cloneCtx.getImageData calls our wrapped deterministic perturbation once.
          const img = cloneCtx.getImageData(0, 0, w, h);
          cloneCtx.putImageData(img, 0, 0);
          return clone;
        };

        const wrappedToDataURL = function toDataURL(...args) {
          try {
            const clone = makePerturbedClone(this);
            if (clone) {
              return origToDataURL.apply(clone, args);
            }
          } catch (_) {
            // Tainted or WebGL canvas: fall through to native behavior cleanly.
          }
          return origToDataURL.apply(this, args);
        };
        markNative(wrappedToDataURL, "toDataURL");
        HTMLCanvasElement.prototype.toDataURL = wrappedToDataURL;

        if (typeof origToBlob === "function") {
          const wrappedToBlob = function toBlob(callback, ...rest) {
            try {
              const clone = makePerturbedClone(this);
              if (clone) {
                return origToBlob.call(clone, callback, ...rest);
              }
            } catch (_) {}
            return origToBlob.call(this, callback, ...rest);
          };
          markNative(wrappedToBlob, "toBlob");
          HTMLCanvasElement.prototype.toBlob = wrappedToBlob;
        }
      }
    } catch (_) {}
  }

  // 4. WebGL1 & WebGL2 vendor/renderer spoofing + deterministic subtle readPixels noise
  if (CFG.webglPolicy !== "off") try {
    const webglSeedInt = hashSeed("webgl:" + CFG.seeds.webgl);
    const patchWebGLProto = (proto) => {
      if (!proto) return;
      const origGetParameter = proto.getParameter;
      if (typeof origGetParameter === "function") {
        const wrappedGetParameter = function getParameter(param) {
          if (param === 37445) return CFG.webgl.vendor;
          if (param === 37446) return CFG.webgl.renderer;
          if (param === 7936) return "WebKit";
          if (param === 7937) return "WebKit WebGL";
          return origGetParameter.call(this, param);
        };
        markNative(wrappedGetParameter, "getParameter");
        proto.getParameter = wrappedGetParameter;
      }

      const origGetExtension = proto.getExtension;
      if (typeof origGetExtension === "function") {
        const wrappedGetExtension = function getExtension(name) {
          const ext = origGetExtension.call(this, name);
          if (!ext && name === "WEBGL_debug_renderer_info") {
            return { UNMASKED_VENDOR_WEBGL: 37445, UNMASKED_RENDERER_WEBGL: 37446 };
          }
          return ext;
        };
        markNative(wrappedGetExtension, "getExtension");
        proto.getExtension = wrappedGetExtension;
      }

      const origReadPixels = proto.readPixels;
      if (typeof origReadPixels === "function") {
        const wrappedReadPixels = function readPixels(x, y, w, h, format, type, pixels, ...rest) {
          const res = origReadPixels.call(this, x, y, w, h, format, type, pixels, ...rest);
          try {
            if (pixels instanceof Uint8Array && pixels.length >= 16) {
              const rand = makePrng((webglSeedInt ^ hashSeed(w + "x" + h)) >>> 0);
              const pxCount = Math.floor(pixels.length / 4);
              const picks = Math.min(8, pxCount);
              for (let i = 0; i < picks; i++) {
                const idx = Math.floor(rand() * pxCount) * 4;
                if (pixels[idx + 3] === 0) continue;
                const ch = Math.floor(rand() * 3);
                const cur = pixels[idx + ch];
                pixels[idx + ch] = cur === 0 ? 1 : cur === 255 ? 254 : cur + (rand() < 0.5 ? -1 : 1);
              }
            }
          } catch (_) {}
          return res;
        };
        markNative(wrappedReadPixels, "readPixels");
        proto.readPixels = wrappedReadPixels;
      }
    };

    if (typeof WebGLRenderingContext !== "undefined") {
      patchWebGLProto(WebGLRenderingContext.prototype);
    }
    if (typeof WebGL2RenderingContext !== "undefined") {
      patchWebGLProto(WebGL2RenderingContext.prototype);
    }
  } catch (_) {}

  // 5. AudioContext deterministic subtle noise
  if (CFG.audioPolicy !== "off") try {
    const audioSeedInt = hashSeed("audio:" + CFG.seeds.audio);
    if (typeof AudioBuffer !== "undefined" && AudioBuffer.prototype.getChannelData) {
      const perturbedBuffers = new WeakSet();
      const origGetChannelData = AudioBuffer.prototype.getChannelData;
      const wrappedGetChannelData = function getChannelData(channel) {
        const data = origGetChannelData.call(this, channel);
        if (data && data.length > 0 && !perturbedBuffers.has(data)) {
          perturbedBuffers.add(data);
          const rand = makePrng((audioSeedInt ^ ((channel + 1) * 2654435761)) >>> 0);
          const stride = Math.max(1, Math.floor(data.length / 64));
          for (let i = 0; i < data.length; i += stride) {
            const delta = (rand() - 0.5) * 1e-7;
            data[i] = data[i] + delta;
          }
        }
        return data;
      };
      markNative(wrappedGetChannelData, "getChannelData");
      AudioBuffer.prototype.getChannelData = wrappedGetChannelData;
    }

    if (typeof AnalyserNode !== "undefined" && AnalyserNode.prototype.getFloatFrequencyData) {
      const origGetFloatFreq = AnalyserNode.prototype.getFloatFrequencyData;
      const wrappedGetFloatFreq = function getFloatFrequencyData(array) {
        origGetFloatFreq.call(this, array);
        if (array && array.length > 0) {
          const rand = makePrng((audioSeedInt ^ 0x9e3779b9) >>> 0);
          const stride = Math.max(1, Math.floor(array.length / 32));
          for (let i = 0; i < array.length; i += stride) {
            if (Number.isFinite(array[i])) {
              array[i] = array[i] + (rand() - 0.5) * 1e-4;
            }
          }
        }
      };
      markNative(wrappedGetFloatFreq, "getFloatFrequencyData");
      AnalyserNode.prototype.getFloatFrequencyData = wrappedGetFloatFreq;
    }
  } catch (_) {}

  // 6. WebRTC hard-block when policy === "block"
  if (CFG.webrtcPolicy === "block") {
    const blockedApis = [
      "RTCPeerConnection",
      "webkitRTCPeerConnection",
      "mozRTCPeerConnection",
      "RTCDataChannel",
    ];
    for (const apiName of blockedApis) {
      try {
        Object.defineProperty(window, apiName, {
          value: undefined,
          writable: false,
          enumerable: false,
          configurable: false,
        });
      } catch (_) {
        try {
          window[apiName] = undefined;
        } catch (_) {}
      }
    }
  }

  // 7. ClientRects deterministic sub-pixel noise
  if (CFG.clientRectsPolicy !== "off") {
    try {
      const rectRand = makePrng(hashSeed("rects:" + (CFG.seeds.clientRects || CFG.seeds.canvas)));
      const dx = (rectRand() - 0.5) * 0.0008;
      const dy = (rectRand() - 0.5) * 0.0008;
      const jitterRect = (rect) => {
        if (!rect || typeof rect.width !== "number") return rect;
        if (rect.width === 0 && rect.height === 0) return rect;
        const x = (rect.x ?? rect.left ?? 0) + dx;
        const y = (rect.y ?? rect.top ?? 0) + dy;
        const width = rect.width + dx;
        const height = rect.height + dy;
        if (typeof DOMRect !== "undefined") {
          return new DOMRect(x, y, width, height);
        }
        return {
          x,
          y,
          top: y,
          left: x,
          right: x + width,
          bottom: y + height,
          width,
          height,
          toJSON() {
            return { x, y, top: y, left: x, right: x + width, bottom: y + height, width, height };
          },
        };
      };
      const patchRectProto = (proto) => {
        if (!proto) return;
        if (typeof proto.getBoundingClientRect === "function") {
          const orig = proto.getBoundingClientRect;
          const wrapped = function getBoundingClientRect() {
            return jitterRect(orig.call(this));
          };
          markNative(wrapped, "getBoundingClientRect");
          proto.getBoundingClientRect = wrapped;
        }
        if (typeof proto.getClientRects === "function") {
          const origList = proto.getClientRects;
          const wrappedList = function getClientRects() {
            const list = origList.call(this);
            const arr = [];
            for (let i = 0; i < list.length; i++) {
              arr.push(jitterRect(list[i]));
            }
            arr.item = (idx) => arr[idx] || null;
            return arr;
          };
          markNative(wrappedList, "getClientRects");
          proto.getClientRects = wrappedList;
        }
      };
      if (typeof Element !== "undefined") patchRectProto(Element.prototype);
      if (typeof Range !== "undefined") patchRectProto(Range.prototype);
    } catch (_) {}
  }

  // 8. Font enumeration allowlist aligned with emulated OS
  if (CFG.fontsPolicy !== "off" && Array.isArray(CFG.fonts) && CFG.fonts.length > 0) {
    try {
      const allowedFonts = new Set(CFG.fonts.map((f) => String(f).trim().toLowerCase()));
      const genericFonts = new Set([
        "serif",
        "sans-serif",
        "monospace",
        "cursive",
        "fantasy",
        "system-ui",
        "ui-sans-serif",
        "ui-serif",
        "ui-monospace",
        "emoji",
      ]);
      if (document && document.fonts && typeof document.fonts.check === "function") {
        const origCheck = document.fonts.check.bind(document.fonts);
        const wrappedCheck = function check(fontSpec, text) {
          try {
            const familyMatch = String(fontSpec || "").match(/(?:["']([^"']+)["']|\s+([A-Za-z][A-Za-z0-9\s-]+))\s*$/);
            const family = (familyMatch && (familyMatch[1] || familyMatch[2]) || "").trim().toLowerCase();
            if (family && !genericFonts.has(family) && !allowedFonts.has(family)) {
              return false;
            }
          } catch (_) {}
          return origCheck(fontSpec, text);
        };
        markNative(wrappedCheck, "check");
        Object.defineProperty(document.fonts, "check", {
          value: wrappedCheck,
          writable: true,
          configurable: true,
        });
      }
    } catch (_) {}
  }

  // 9. MediaDevices enumeration spoofing / blocking
  if (CFG.mediaDevicesPolicy !== "real") {
    try {
      if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === "function") {
        const mediaRand = makePrng(hashSeed("media:" + CFG.seeds.audio));
        const makeId = () => {
          let hex = "";
          for (let i = 0; i < 64; i++) {
            hex += Math.floor(mediaRand() * 16).toString(16);
          }
          return hex;
        };
        const fakeList = [];
        if (CFG.mediaDevicesPolicy === "spoof") {
          const groupA = makeId();
          const groupV = makeId();
          const counts = CFG.mediaDevices || { audioinput: 1, audiooutput: 2, videoinput: 1 };
          for (let i = 0; i < (counts.audioinput || 0); i++) {
            fakeList.push({
              deviceId: i === 0 ? "default" : makeId(),
              kind: "audioinput",
              label: "",
              groupId: groupA,
              toJSON() { return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId }; },
            });
          }
          for (let i = 0; i < (counts.audiooutput || 0); i++) {
            fakeList.push({
              deviceId: i === 0 ? "default" : makeId(),
              kind: "audiooutput",
              label: "",
              groupId: groupA,
              toJSON() { return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId }; },
            });
          }
          for (let i = 0; i < (counts.videoinput || 0); i++) {
            fakeList.push({
              deviceId: makeId(),
              kind: "videoinput",
              label: "",
              groupId: groupV,
              toJSON() { return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId }; },
            });
          }
        }
        const wrappedEnum = function enumerateDevices() {
          return Promise.resolve(fakeList.map((d) => Object.assign({}, d)));
        };
        markNative(wrappedEnum, "enumerateDevices");
        Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
          value: wrappedEnum,
          writable: true,
          configurable: true,
        });
      }
    } catch (_) {}
  }

  // 10. SpeechSynthesis voices aligned with emulated OS
  if (CFG.speechVoicesPolicy !== "off") {
    try {
      if (typeof window.speechSynthesis !== "undefined" && typeof window.speechSynthesis.getVoices === "function") {
        const osVoices =
          CFG.osFamily === "windows"
            ? [
                { name: "Microsoft David - English (United States)", lang: "en-US", default: true, localService: true },
                { name: "Microsoft Zira - English (United States)", lang: "en-US", default: false, localService: true },
                { name: "Microsoft Mark - English (United States)", lang: "en-US", default: false, localService: true },
              ]
            : [
                { name: "Samantha", lang: "en-US", default: true, localService: true },
                { name: "Alex", lang: "en-US", default: false, localService: true },
                { name: "Victoria", lang: "en-US", default: false, localService: true },
                { name: "Karen", lang: "en-AU", default: false, localService: true },
              ];
        const voiceObjects = osVoices.map((v) =>
          Object.freeze({
            default: v.default,
            lang: v.lang,
            localService: v.localService,
            name: v.name,
            voiceURI: v.name,
          })
        );
        const wrappedGetVoices = function getVoices() {
          return voiceObjects.slice();
        };
        markNative(wrappedGetVoices, "getVoices");
        Object.defineProperty(window.speechSynthesis, "getVoices", {
          value: wrappedGetVoices,
          writable: true,
          configurable: true,
        });
      }
    } catch (_) {}
  }

  // 11. Geolocation hard-block when mode === "block"
  if (CFG.geolocationMode === "block") {
    try {
      if (navigator.geolocation) {
        const denyGeo = function (_ok, err) {
          if (typeof err === "function") {
            err({ code: 1, message: "User denied Geolocation", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
          }
        };
        markNative(denyGeo, "getCurrentPosition");
        Object.defineProperty(navigator.geolocation, "getCurrentPosition", { value: denyGeo, configurable: true });
        Object.defineProperty(navigator.geolocation, "watchPosition", {
          value: markNative(function (_ok, err) { denyGeo(_ok, err); return 0; }, "watchPosition"),
          configurable: true,
        });
      }
    } catch (_) {}
  }

  // 12. Port scan protection: block loopback / local host probes from page scripts
  if (CFG.portScanProtection) {
    try {
      const allowPorts = new Set(CFG.portScanAllowlist || []);
      const isBlockedLocalUrl = (raw) => {
        try {
          const parsed = new URL(String(raw), window.location && window.location.href ? window.location.href : "https://example.com");
          const host = (parsed.hostname || "").toLowerCase();
          const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1" || host === "[::1]";
          if (!isLoopback) return false;
          const pageHost = (window.location && window.location.hostname || "").toLowerCase();
          if (pageHost === host) return false;
          const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80);
          return !allowPorts.has(port);
        } catch (_) {
          return false;
        }
      };

      if (typeof window.fetch === "function") {
        const origFetch = window.fetch;
        const wrappedFetch = function fetch(input, init) {
          const target = typeof input === "string" ? input : (input && input.url);
          if (target && isBlockedLocalUrl(target)) {
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          return origFetch.call(this, input, init);
        };
        markNative(wrappedFetch, "fetch");
        window.fetch = wrappedFetch;
      }

      if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype.open) {
        const origOpen = XMLHttpRequest.prototype.open;
        const wrappedOpen = function open(method, url, ...rest) {
          if (url && isBlockedLocalUrl(url)) {
            throw new DOMException("NetworkError: Blocked by port scan protection", "SecurityError");
          }
          return origOpen.call(this, method, url, ...rest);
        };
        markNative(wrappedOpen, "open");
        XMLHttpRequest.prototype.open = wrappedOpen;
      }

      if (typeof WebSocket === "function") {
        const OrigWS = WebSocket;
        const WrappedWS = function WebSocket(url, protocols) {
          if (url && isBlockedLocalUrl(url)) {
            throw new DOMException("SecurityError: Blocked by port scan protection", "SecurityError");
          }
          return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
        };
        WrappedWS.prototype = OrigWS.prototype;
        WrappedWS.CONNECTING = OrigWS.CONNECTING;
        WrappedWS.OPEN = OrigWS.OPEN;
        WrappedWS.CLOSING = OrigWS.CLOSING;
        WrappedWS.CLOSED = OrigWS.CLOSED;
        markNative(WrappedWS, "WebSocket");
        window.WebSocket = WrappedWS;
      }
    } catch (_) {}
  }
})();
`;
}

const sessionIdentityMap = new WeakMap();

/**
 * Configure per-profile Electron Session UA and Accept-Language request headers.
 */
function configureSessionIdentity(ses, identity) {
  ses.setUserAgent(identity.userAgent, identity.acceptLanguage);
  const alreadyHooked = sessionIdentityMap.has(ses);
  sessionIdentityMap.set(ses, identity);

  if (!alreadyHooked) {
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const current = sessionIdentityMap.get(ses);
      const headers = { ...(details.requestHeaders || {}) };
      if (current) {
        headers["User-Agent"] = current.userAgent;
        headers["Accept-Language"] = current.acceptLanguage;
      }
      callback({ requestHeaders: headers });
    });
  }
}

/**
 * Attach CDP 1.3 and enforce full timezone, locale, UA/Client Hints, hardware concurrency,
 * and deterministic main-world fingerprint injection BEFORE first external loadURL.
 */
async function attachFingerprintToWebContents(webContents, identity) {
  const rtcHandling =
    identity.webrtcPolicy === "real" ? "default_public_interface_only" : "disable_non_proxied_udp";
  webContents.setWebRTCIPHandlingPolicy(rtcHandling);
  webContents.setUserAgent(identity.userAgent);

  // A brand-new WebContentsView has no active RenderFrameHost until its first document
  // loads, causing CDP Page/Emulation commands to hang forever. Bootstrapping local
  // about:blank (zero network) spawns the frame cleanly before any real navigation.
  if (
    typeof webContents.getURL === "function" &&
    typeof webContents.loadURL === "function" &&
    !webContents.getURL()
  ) {
    await webContents.loadURL("about:blank");
  }

  const dbg = webContents.debugger;
  if (!dbg.isAttached()) {
    dbg.attach("1.3");
  }

  await dbg.sendCommand("Page.enable");
  await dbg.sendCommand("Emulation.setTimezoneOverride", {
    timezoneId: identity.timezone || DEFAULT_TIMEZONE,
  });
  await dbg.sendCommand("Emulation.setLocaleOverride", {
    locale: identity.locale || "en-US",
  });
  await dbg.sendCommand("Emulation.setUserAgentOverride", {
    userAgent: identity.userAgent,
    acceptLanguage: identity.acceptLanguage,
    platform: identity.navigatorPlatform,
    userAgentMetadata: identity.userAgentMetadata,
  });
  await dbg.sendCommand("Emulation.setHardwareConcurrencyOverride", {
    hardwareConcurrency: identity.hardwareConcurrency,
  });

  const source = buildFingerprintInjectionScript(identity);
  await dbg.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source });

  if (
    identity.geolocation &&
    identity.geolocationMode !== "block" &&
    identity.geolocationMode !== "prompt"
  ) {
    await dbg.sendCommand("Emulation.setGeolocationOverride", {
      latitude: identity.geolocation.latitude,
      longitude: identity.geolocation.longitude,
      accuracy: identity.geolocation.accuracy || 35,
    });
  }
}

module.exports = {
  buildChromeIdentity,
  buildFingerprintInjectionScript,
  buildAcceptLanguage,
  sanitizeChromeUserAgent,
  configureSessionIdentity,
  attachFingerprintToWebContents,
};
