"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PIN_FILE = path.resolve(__dirname, "../../.cache/macos-signing-identity.json");

function resolveSigningIdentity({ env = process.env, pinFile = DEFAULT_PIN_FILE, run = execFileSync } = {}) {
  const requested = (env.PRISM_MAC_SIGNING_IDENTITY || "").trim();
  if (requested === "-") return { hash: "-", name: "ad-hoc (explicitly requested)" };

  let pinned = null;
  if (!requested && fs.existsSync(pinFile)) {
    pinned = JSON.parse(fs.readFileSync(pinFile, "utf8"));
    if (!pinned || !/^[A-F0-9]{40}$/.test(pinned.hash)) {
      throw new Error(`Invalid signing identity pin: ${pinFile}`);
    }
  }
  const output = run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  const identities = [...output.matchAll(/^\s*\d+\) ([A-F0-9]{40}) "([^"]+)"\s*$/gm)]
    .map((match) => ({ hash: match[1], name: match[2] }));
  const selector = requested || pinned?.hash;
  if (selector) {
    const match = identities.find((item) => item.hash === selector.toUpperCase() || item.name === selector);
    if (!match) {
      throw new Error("The selected macOS signing certificate is unavailable. Restore it or set PRISM_MAC_SIGNING_IDENTITY to the intended certificate; refusing to change app identity silently.");
    }
    return match;
  }
  for (const prefix of ["Developer ID Application:", "Apple Development:", "Mac Developer:"]) {
    const candidates = identities.filter((item) => item.name.startsWith(prefix));
    if (candidates.length > 1) {
      throw new Error("Multiple macOS signing certificates found. Set PRISM_MAC_SIGNING_IDENTITY to the intended certificate name or SHA-1 fingerprint.");
    }
    if (candidates.length === 1) return candidates[0];
  }
  // CI artifacts without signing credentials retain the existing ad-hoc build
  // option. Local builds must opt in explicitly so upgrades do not lose identity.
  if (env.CI || env.GITHUB_ACTIONS) return { hash: "-", name: "ad-hoc (CI without certificate)" };
  throw new Error("No macOS signing certificate found. Install one or explicitly set PRISM_MAC_SIGNING_IDENTITY=- for an ad-hoc test build (permissions may be requested after every update).");
}

// Thin and universal Mach-O headers, in either byte order.
const machoMagic = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file) {
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(4);
    return fs.readSync(fd, header, 0, 4, 0) === 4 && machoMagic.has(header.readUInt32BE());
  } finally {
    fs.closeSync(fd);
  }
}

function seal(file, identity) {
  execFileSync("/usr/bin/codesign", ["--force", "--sign", identity.hash, "--timestamp=none", file]);
}

function sealNestedCode(dir, identity) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sealNestedCode(file, identity);
      if (/\.(framework|app|xpc|appex)$/.test(entry.name)) seal(file, identity);
    } else if (entry.isFile() && isMachO(file)) {
      seal(file, identity);
    }
  }
}

module.exports = function sealMacApp({ appOutDir, electronPlatformName, packager }) {
  if (electronPlatformName !== "darwin" || packager.platformSpecificBuildOptions.identity !== null) return;
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const identity = resolveSigningIdentity();
  console.log(`[signing] ${identity.name}`);
  // Sign children before their containers, including the frozen Python runtime.
  // The certificate and bundle identifier give successive builds the same
  // designated requirement for Keychain and macOS privacy permissions.
  sealNestedCode(path.join(app, "Contents", "Frameworks"), identity);
  sealNestedCode(path.join(app, "Contents", "Resources", "backend"), identity);
  seal(app, identity);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  if (identity.hash !== "-") {
    fs.mkdirSync(path.dirname(DEFAULT_PIN_FILE), { recursive: true, mode: 0o700 });
    const temporary = `${DEFAULT_PIN_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(temporary, JSON.stringify(identity, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temporary, DEFAULT_PIN_FILE);
  }
};

module.exports.resolveSigningIdentity = resolveSigningIdentity;
