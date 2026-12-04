"""Multi-kernel browser discovery, registry persistence, and isolated external launcher.

Supports two distinct runtime paths:
1. Embedded Chromium (Electron ``WebContentsView``) — one real Chromium version
   supplied by the Electron host, with per-profile isolation in the workspace.
2. Real Firefox / Camoufox (Gecko) and external Chrome / Edge — auto-discovered
   from local caches and standard OS paths (plus user-registered custom binaries).
   External Chromium keeps its native browser identity for login compatibility;
   Gecko retains ``user.js`` hardening and Camoufox hardware configuration. Both
   use isolated profile directories and a session-owned fail-closed proxy relay.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any, Literal

import psutil
from loguru import logger
from pydantic import BaseModel, Field

from .fs_permissions import create_private_directory, protect_path, reject_reparse_paths
from .isolation.chrome_presets import (
    DEFAULT_FIREFOX_MAJOR,
    gecko_webgl_identity,
    normalize_kernel_choice,
)
from .isolation.policy import IsolationPolicy
from .network_catalog import now as settings_now

KernelFamily = Literal["chromium", "firefox"]
KernelBrand = Literal["chrome", "edge", "firefox", "camoufox"]
KernelLaunchMode = Literal["embedded", "external"]
KernelSource = Literal["builtin", "camoufox_cache", "system", "custom"]

KERNEL_REGISTRY_SETTING_KEY = "kernel_registry"

_SCRUBBED_PROXY_ENV_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)

_MAJOR_RE = re.compile(r"(\d{2,3})(?:\.\d+)*")


class KernelUnavailableError(RuntimeError):
    """Raised when a profile's selected browser kernel cannot be resolved or started."""

    def __init__(self, code: str, message: str, status: int = 409):
        self.code = code
        self.status = status
        super().__init__(message)


class KernelInfo(BaseModel):
    """Serializable descriptor for an available or configured browser kernel."""

    id: str
    name: str
    family: KernelFamily
    brand: KernelBrand
    version: str
    major: int | None = None
    launch_mode: KernelLaunchMode
    source: KernelSource
    executable_path: str | None = None
    available: bool = True
    is_default: bool = False
    supported_versions: list[int] = Field(default_factory=list)
    description: str = ""


class CustomKernelConfig(BaseModel):
    """User-registered external kernel binary stored in SQLite."""

    id: str
    name: str
    family: KernelFamily
    brand: KernelBrand
    executable_path: str
    version: str = ""
    major: int | None = None
    # Internal provenance only; never trust a caller's display version as native identity.
    version_verified: bool = False
    version_size: int | None = None
    version_mtime_ns: int | None = None
    version_inode: int | None = None


def _parse_major(version_text: str | None) -> int | None:
    if not version_text:
        return None
    match = _MAJOR_RE.search(version_text)
    if not match:
        return None
    try:
        val = int(match.group(1))
        return val if 50 <= val <= 999 else None
    except ValueError:
        return None


def _embedded_chromium_version() -> tuple[str, int | None]:
    """Use only the real Electron host version; never invent an installed kernel."""
    version = os.environ.get("CPM_EMBEDDED_CHROMIUM_VERSION", "").strip()
    if re.fullmatch(r"[0-9]{2,3}\.[0-9]+\.[0-9]+\.[0-9]+", version):
        major = _parse_major(version)
        if major is not None:
            return version, major
    return "unknown", None


def resolve_executable_path(raw_path: str, *, family_hint: str | None = None) -> Path:
    """Resolve a user-supplied binary path or macOS ``.app`` bundle into an executable file."""
    cleaned = str(raw_path or "").strip()
    if not cleaned or len(cleaned) > 1024 or any(ord(ch) < 32 for ch in cleaned):
        raise ValueError("Invalid kernel executable path")
    candidate = Path(cleaned).expanduser()
    if candidate.is_dir() and candidate.suffix.lower() == ".app":
        macos_dir = candidate / "Contents" / "MacOS"
        if macos_dir.is_dir():
            preferred_names = (
                ("camoufox", "firefox", "firefox-bin")
                if family_hint == "firefox"
                else (
                    "Google Chrome",
                    "Microsoft Edge",
                    "Chromium",
                    "Brave Browser",
                    "camoufox",
                    "firefox",
                )
            )
            for name in preferred_names:
                probe = macos_dir / name
                if probe.is_file():
                    return probe.resolve()
            # Fallback to the first executable inside Contents/MacOS.
            for child in sorted(macos_dir.iterdir()):
                if child.is_file() and os.access(child, os.X_OK):
                    return child.resolve()
    return candidate.resolve()


def validate_kernel_executable(path: Path) -> tuple[bool, str | None]:
    """Check whether ``path`` is a safe, runnable executable binary."""
    try:
        resolved = path.resolve(strict=True)
        info = resolved.stat()
    except OSError:
        return False, "Kernel executable file does not exist."
    if not stat.S_ISREG(info.st_mode):
        return False, "Kernel path is not a regular executable file."
    if os.name != "nt":
        if info.st_mode & (stat.S_ISUID | stat.S_ISGID):
            return False, "Kernel executable has elevated setuid/setgid permissions."
        if not os.access(resolved, os.X_OK):
            return False, "Kernel file is not executable."
    return True, None


def probe_binary_version(executable: Path) -> str:
    """Best-effort, fast version detection via ``--version``."""
    if not executable.is_file():
        return ""
    try:
        res = subprocess.run(
            [str(executable), "--version"],
            capture_output=True,
            timeout=4,
            check=False,
        )
        raw = (res.stdout or res.stderr or b"").decode("utf-8", "replace").strip()
        first_line = raw.splitlines()[0].strip() if raw else ""
        match = re.search(r"(\d+\.\d+(?:\.\d+){0,2})", first_line)
        return match.group(1) if match else first_line[:48]
    except (OSError, subprocess.TimeoutExpired):
        return ""


def probe_native_chromium_version(executable: Path) -> str:
    """Read the actual native binary version, never a user-supplied version label."""
    version = ""
    if sys.platform == "darwin" and executable.parent.name == "MacOS":
        # Inspect bundle metadata without opening a browser window or its profile.
        try:
            import plistlib

            with (executable.parent.parent / "Info.plist").open("rb") as handle:
                metadata = plistlib.load(handle)
            version = str(
                metadata.get("CFBundleShortVersionString") or metadata.get("CFBundleVersion") or ""
            )
        except (OSError, ValueError, TypeError, AttributeError):
            return ""
    elif not sys.platform.startswith("win"):
        # Windows GUI binaries may open a window instead of reporting --version.
        # Until a native file-version reader is available, explicitly report unknown.
        version = probe_binary_version(executable)
    version = version.strip()
    if re.fullmatch(r"[0-9]{2,3}\.[0-9]+\.[0-9]+\.[0-9]+", version) and _parse_major(version):
        return version
    return ""


def _binary_version_signature(executable: Path) -> tuple[int, int, int] | None:
    try:
        info = executable.stat()
    except OSError:
        return None
    return info.st_size, info.st_mtime_ns, info.st_ino


def _camoufox_cache_roots() -> list[Path]:
    roots: list[Path] = []
    override = os.environ.get("CPM_CAMOUFOX_CACHE_DIR")
    if override:
        roots.append(Path(override).expanduser())
    home = Path.home()
    if sys.platform == "darwin":
        roots.append(home / "Library" / "Caches" / "camoufox")
    elif sys.platform.startswith("win"):
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            roots.append(Path(local_app) / "camoufox")
        roots.append(home / "AppData" / "Local" / "camoufox")
    else:
        xdg = os.environ.get("XDG_CACHE_HOME")
        if xdg:
            roots.append(Path(xdg) / "camoufox")
        roots.append(home / ".cache" / "camoufox")
    return roots


def _find_camoufox_binary_in_dir(build_dir: Path) -> Path | None:
    if sys.platform == "darwin":
        candidates = (
            build_dir / "Camoufox.app" / "Contents" / "MacOS" / "camoufox",
            build_dir / "Camoufox.app" / "Contents" / "MacOS" / "firefox",
            build_dir / "camoufox",
        )
    elif sys.platform.startswith("win"):
        candidates = (
            build_dir / "camoufox.exe",
            build_dir / "firefox.exe",
        )
    else:
        candidates = (
            build_dir / "camoufox-bin",
            build_dir / "camoufox",
            build_dir / "firefox",
        )
    for cand in candidates:
        if cand.is_file():
            return cand.resolve()
    return None


def _discover_camoufox_kernels() -> list[KernelInfo]:
    discovered: list[KernelInfo] = []
    seen_paths: set[str] = set()

    explicit_env = os.environ.get("CPM_CAMOUFOX_PATH")
    if explicit_env:
        try:
            exe = resolve_executable_path(explicit_env, family_hint="firefox")
            ok, _ = validate_kernel_executable(exe)
            if ok:
                ver = probe_binary_version(exe) or str(DEFAULT_FIREFOX_MAJOR)
                major = _parse_major(ver)
                discovered.append(
                    KernelInfo(
                        id="camoufox:env",
                        name=f"Camoufox ({ver})",
                        family="firefox",
                        brand="camoufox",
                        version=ver,
                        major=major,
                        launch_mode="external",
                        source="camoufox_cache",
                        executable_path=str(exe),
                        available=True,
                        supported_versions=[major] if major is not None else [],
                        description="Camoufox Gecko antidetect kernel (CPM_CAMOUFOX_PATH).",
                    )
                )
                seen_paths.add(str(exe))
        except ValueError:
            pass

    for root in _camoufox_cache_roots():
        if not root.is_dir():
            continue
        # Direct binary directly under root (legacy Camoufox cache layout)
        direct_bin = _find_camoufox_binary_in_dir(root)
        if direct_bin and str(direct_bin) not in seen_paths:
            ver_text = ""
            ver_file = root / "version.json"
            if ver_file.is_file():
                try:
                    meta = json.loads(ver_file.read_text(encoding="utf-8"))
                    ver_text = str(meta.get("version") or "")
                    if meta.get("build"):
                        ver_text = f"{ver_text}-{meta['build']}"
                except (OSError, ValueError):
                    pass
            ver_text = ver_text or str(DEFAULT_FIREFOX_MAJOR)
            major = _parse_major(ver_text)
            discovered.append(
                KernelInfo(
                    id="camoufox:default",
                    name=f"Camoufox {ver_text}",
                    family="firefox",
                    brand="camoufox",
                    version=ver_text,
                    major=major,
                    launch_mode="external",
                    source="camoufox_cache",
                    executable_path=str(direct_bin),
                    available=True,
                    supported_versions=[major] if major is not None else [],
                    description="Native C++ Gecko antidetect engine (FlowerBrowser-class).",
                )
            )
            seen_paths.add(str(direct_bin))

        browsers_root = root / "browsers"
        if not browsers_root.is_dir():
            continue
        for channel_dir in sorted(browsers_root.iterdir()):
            if not channel_dir.is_dir():
                continue
            for build_dir in sorted(channel_dir.iterdir(), reverse=True):
                if not build_dir.is_dir():
                    continue
                build_exe = _find_camoufox_binary_in_dir(build_dir)
                if build_exe is None or str(build_exe) in seen_paths:
                    continue
                ok, _ = validate_kernel_executable(build_exe)
                if not ok:
                    continue
                ver_text = build_dir.name
                ver_file = build_dir / "version.json"
                if ver_file.is_file():
                    try:
                        meta = json.loads(ver_file.read_text(encoding="utf-8"))
                        base_v = str(meta.get("version") or "")
                        build_v = str(meta.get("build") or "")
                        if base_v:
                            ver_text = f"{base_v}-{build_v}" if build_v else base_v
                    except (OSError, ValueError):
                        pass
                major = _parse_major(ver_text)
                kid = f"camoufox:{build_dir.name}"
                discovered.append(
                    KernelInfo(
                        id=kid,
                        name=f"Camoufox {ver_text}",
                        family="firefox",
                        brand="camoufox",
                        version=ver_text,
                        major=major,
                        launch_mode="external",
                        source="camoufox_cache",
                        executable_path=str(build_exe),
                        available=True,
                        supported_versions=[major] if major is not None else [],
                        description="Native C++ Gecko antidetect kernel with isolated profile & Mihomo tunnel.",
                    )
                )
                seen_paths.add(str(build_exe))

    # Sort highest major version first
    discovered.sort(key=lambda item: (item.major or 0, item.version), reverse=True)
    return discovered


def _discover_system_browsers() -> list[KernelInfo]:
    """Detect standard OS installations of Firefox, Google Chrome, and Microsoft Edge."""
    specs: list[tuple[str, str, KernelFamily, KernelBrand, list[Path | str]]] = []
    if sys.platform == "darwin":
        specs = [
            (
                "system:firefox",
                "Firefox (System)",
                "firefox",
                "firefox",
                [Path("/Applications/Firefox.app/Contents/MacOS/firefox")],
            ),
            (
                "system:chrome",
                "Google Chrome (System)",
                "chromium",
                "chrome",
                [Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")],
            ),
            (
                "system:edge",
                "Microsoft Edge (System)",
                "chromium",
                "edge",
                [Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")],
            ),
        ]
    elif sys.platform.startswith("win"):
        pf = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
        pf86 = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
        local = Path(os.environ.get("LOCALAPPDATA", ""))
        specs = [
            (
                "system:firefox",
                "Firefox (System)",
                "firefox",
                "firefox",
                [pf / "Mozilla Firefox" / "firefox.exe", pf86 / "Mozilla Firefox" / "firefox.exe"],
            ),
            (
                "system:chrome",
                "Google Chrome (System)",
                "chromium",
                "chrome",
                [
                    pf / "Google" / "Chrome" / "Application" / "chrome.exe",
                    pf86 / "Google" / "Chrome" / "Application" / "chrome.exe",
                    local / "Google" / "Chrome" / "Application" / "chrome.exe",
                ],
            ),
            (
                "system:edge",
                "Microsoft Edge (System)",
                "chromium",
                "edge",
                [
                    pf86 / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                    pf / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                ],
            ),
        ]
    else:
        specs = [
            ("system:firefox", "Firefox (System)", "firefox", "firefox", ["firefox"]),
            (
                "system:chrome",
                "Google Chrome (System)",
                "chromium",
                "chrome",
                ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
            ),
            (
                "system:edge",
                "Microsoft Edge (System)",
                "chromium",
                "edge",
                ["microsoft-edge", "microsoft-edge-stable"],
            ),
        ]

    found: list[KernelInfo] = []
    for kid, label, family, brand, candidates in specs:
        exe: Path | None = None
        for cand in candidates:
            if isinstance(cand, str):
                which_path = shutil.which(cand)
                if which_path:
                    exe = Path(which_path).resolve()
                    break
            elif cand.is_file():
                exe = cand.resolve()
                break
        if exe is None:
            continue
        ok, _ = validate_kernel_executable(exe)
        if not ok:
            continue
        ver = ""
        # Avoid invoking GUI binaries that might flash on Windows; parse macOS Info.plist when possible.
        if sys.platform == "darwin" and exe.parent.name == "MacOS":
            plist_path = exe.parent.parent / "Info.plist"
            if plist_path.is_file():
                try:
                    import plistlib

                    with plist_path.open("rb") as fh:
                        plist = plistlib.load(fh)
                    ver = str(
                        plist.get("CFBundleShortVersionString")
                        or plist.get("CFBundleVersion")
                        or ""
                    )
                except Exception:  # noqa: BLE001
                    ver = ""
        elif not sys.platform.startswith("win"):
            ver = probe_binary_version(exe)

        major = _parse_major(ver)
        if major is None and family == "firefox":
            major = DEFAULT_FIREFOX_MAJOR
        found.append(
            KernelInfo(
                id=kid,
                name=f"{label} {major}" if major else label,
                family=family,
                brand=brand,
                version=ver or (str(major) if major is not None else "unknown"),
                major=major,
                launch_mode="external",
                source="system",
                executable_path=str(exe),
                available=True,
                supported_versions=[major] if major is not None else [],
                description=(
                    "Local Gecko/Firefox binary launched with isolated profile, user.js hardening & Mihomo tunnel."
                    if family == "firefox"
                    else "Local external Chromium binary launched with isolated user-data-dir & Mihomo tunnel."
                ),
            )
        )
    return found


class KernelRegistry:
    """Manages built-in, auto-discovered, and user-registered browser kernels."""

    def __init__(self, connection: Any | None = None):
        self.connection = connection

    def _read_config(self) -> dict[str, Any]:
        if self.connection is None:
            return {"default_kernel_id": "embedded-chromium", "custom_kernels": []}
        try:
            row = self.connection.execute(
                "SELECT value FROM network_settings WHERE key = ?",
                (KERNEL_REGISTRY_SETTING_KEY,),
            ).fetchone()
        except Exception:  # noqa: BLE001
            return {"default_kernel_id": "embedded-chromium", "custom_kernels": []}
        if not row:
            return {"default_kernel_id": "embedded-chromium", "custom_kernels": []}
        try:
            parsed = json.loads(row[0])
            if isinstance(parsed, dict):
                return {
                    "default_kernel_id": str(
                        parsed.get("default_kernel_id") or "embedded-chromium"
                    ),
                    "custom_kernels": list(parsed.get("custom_kernels") or []),
                }
        except ValueError:
            pass
        return {"default_kernel_id": "embedded-chromium", "custom_kernels": []}

    def _write_config(self, cfg: dict[str, Any]) -> None:
        if self.connection is None:
            return
        stamp = settings_now()
        encoded = json.dumps(cfg, ensure_ascii=False)
        with self.connection:
            self.connection.execute(
                "INSERT INTO network_settings (key, value, updated_at) VALUES (?,?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (KERNEL_REGISTRY_SETTING_KEY, encoded, stamp),
            )

    def list_kernels(self) -> list[KernelInfo]:
        """Return all built-in, auto-discovered, and custom kernels."""
        cfg = self._read_config()
        default_id = cfg["default_kernel_id"]

        version, major = _embedded_chromium_version()
        embedded = KernelInfo(
            id="embedded-chromium",
            name="Prism Chromium (内置内核)",
            family="chromium",
            brand="chrome",
            version=version,
            major=major,
            launch_mode="embedded",
            source="builtin",
            executable_path=None,
            available=True,
            is_default=(default_id == "embedded-chromium"),
            supported_versions=[major] if major is not None else [],
            description="Single-window embedded Chromium engine; version follows the Electron host.",
        )

        kernels: list[KernelInfo] = [embedded]
        kernels.extend(_discover_camoufox_kernels())
        kernels.extend(_discover_system_browsers())

        for raw in cfg["custom_kernels"]:
            if not isinstance(raw, dict):
                continue
            try:
                entry = CustomKernelConfig.model_validate(raw)
            except Exception:  # noqa: BLE001
                continue
            exe = Path(entry.executable_path)
            ok, _ = validate_kernel_executable(exe)
            major = entry.major or _parse_major(entry.version)
            version = entry.version or (str(major) if major else "custom")
            if entry.family == "chromium":
                # Listing must not execute arbitrary registered binaries. Only a
                # registration-time probe for this exact file snapshot is trusted.
                expected_signature = (
                    entry.version_size,
                    entry.version_mtime_ns,
                    entry.version_inode,
                )
                if (
                    ok
                    and entry.version_verified
                    and _binary_version_signature(exe) == expected_signature
                ):
                    major = _parse_major(entry.version)
                    version = entry.version
                else:
                    major = None
                    version = "unknown"
            kernels.append(
                KernelInfo(
                    id=entry.id,
                    name=entry.name,
                    family=entry.family,
                    brand=entry.brand,
                    version=version,
                    major=major,
                    launch_mode="external",
                    source="custom",
                    executable_path=entry.executable_path,
                    available=ok,
                    supported_versions=[major] if major is not None else [],
                    description="User-configured external browser kernel.",
                )
            )

        has_default = False
        for item in kernels:
            if item.id == default_id and item.available:
                item.is_default = True
                has_default = True
            else:
                item.is_default = False
        if not has_default:
            kernels[0].is_default = True
        return kernels

    def get_kernel(self, kernel_id: str) -> KernelInfo | None:
        for item in self.list_kernels():
            if item.id == kernel_id:
                return item
        return None

    def set_default_kernel(self, kernel_id: str) -> KernelInfo:
        target = self.get_kernel(kernel_id)
        if target is None:
            raise ValueError(f"Unknown kernel ID: {kernel_id}")
        if not target.available:
            raise ValueError(f"Kernel {kernel_id} is not available on this machine")
        cfg = self._read_config()
        cfg["default_kernel_id"] = target.id
        self._write_config(cfg)
        target.is_default = True
        return target

    def register_custom_kernel(
        self,
        *,
        name: str,
        family: KernelFamily,
        brand: KernelBrand | None,
        executable_path: str,
        version: str | None = None,
    ) -> KernelInfo:
        clean_name = name.strip()
        if not clean_name or len(clean_name) > 80:
            raise ValueError("Kernel name must be 1 to 80 characters")
        norm_family, norm_brand = normalize_kernel_choice(family, brand)
        resolved = resolve_executable_path(executable_path, family_hint=norm_family)
        ok, err = validate_kernel_executable(resolved)
        if not ok:
            raise ValueError(err or "Invalid kernel executable")

        version_signature = None
        if norm_family == "chromium":
            before = _binary_version_signature(resolved)
            detected_ver = probe_native_chromium_version(resolved)
            after = _binary_version_signature(resolved)
            if detected_ver and before is not None and after == before:
                version_signature = after
            else:
                detected_ver = ""
        else:
            detected_ver = (version or "").strip() or probe_binary_version(resolved)
        major = _parse_major(detected_ver)
        kid = f"custom:{secrets.token_hex(4)}"
        entry = CustomKernelConfig(
            id=kid,
            name=clean_name,
            family=norm_family,
            brand=norm_brand,
            executable_path=str(resolved),
            version=detected_ver or ("unknown" if norm_family == "chromium" else "custom"),
            major=major,
            version_verified=version_signature is not None,
            version_size=version_signature[0] if version_signature else None,
            version_mtime_ns=version_signature[1] if version_signature else None,
            version_inode=version_signature[2] if version_signature else None,
        )
        cfg = self._read_config()
        cfg["custom_kernels"].append(entry.model_dump())
        self._write_config(cfg)
        return self.get_kernel(kid) or KernelInfo(
            id=entry.id,
            name=entry.name,
            family=entry.family,
            brand=entry.brand,
            version=entry.version,
            major=entry.major,
            launch_mode="external",
            source="custom",
            executable_path=entry.executable_path,
            available=True,
        )

    def remove_custom_kernel(self, kernel_id: str) -> bool:
        if not kernel_id.startswith("custom:"):
            raise ValueError("Only custom kernels can be removed")
        cfg = self._read_config()
        before = len(cfg["custom_kernels"])
        cfg["custom_kernels"] = [
            item for item in cfg["custom_kernels"] if item.get("id") != kernel_id
        ]
        if len(cfg["custom_kernels"]) == before:
            return False
        if cfg["default_kernel_id"] == kernel_id:
            cfg["default_kernel_id"] = "embedded-chromium"
        self._write_config(cfg)
        return True

    def resolve_for_isolation(
        self,
        *,
        kernel_family: str = "chromium",
        kernel_brand: str | None = None,
        kernel_version: int | None = None,
        kernel_id: str | None = None,
    ) -> KernelInfo:
        """Select the concrete runtime kernel for a profile's isolation settings."""
        kernels = self.list_kernels()
        by_id = {k.id: k for k in kernels}
        family, brand = normalize_kernel_choice(kernel_family, kernel_brand)

        if kernel_id:
            chosen = by_id.get(kernel_id)
            if chosen is None:
                raise KernelUnavailableError(
                    "kernel_not_found",
                    f"未找到指定的浏览器内核 ({kernel_id})。请在设置 → 内核管理中心检查或切换环境内核。",
                )
            if not chosen.available:
                raise KernelUnavailableError(
                    "kernel_unavailable",
                    f"浏览器内核「{chosen.name}」路径不可用，请重新配置内核路径或切换内核。",
                )
            if chosen.family != family:
                raise KernelUnavailableError(
                    "kernel_family_mismatch",
                    f"浏览器内核「{chosen.name}」属于 {chosen.family}，与环境的 {family} 内核类型不一致，请重新选择内核。",
                )
            return chosen

        if family == "firefox":
            ff_kernels = [k for k in kernels if k.family == "firefox" and k.available]
            if not ff_kernels:
                raise KernelUnavailableError(
                    "firefox_kernel_missing",
                    "未检测到本机 Firefox / Camoufox 内核。请在「系统设置 → 内核管理中心」添加本机 Camoufox / Firefox 可执行路径，或将环境切换为 Chromium 内核。",
                )
            # Match requested version first, then brand preference (camoufox vs firefox)
            if kernel_version:
                exact_ver = [k for k in ff_kernels if k.major == kernel_version]
                if exact_ver:
                    brand_match = [k for k in exact_ver if k.brand == brand]
                    return brand_match[0] if brand_match else exact_ver[0]
            brand_match = [k for k in ff_kernels if k.brand == brand]
            return brand_match[0] if brand_match else ff_kernels[0]

        # Chromium family defaults to built-in embedded Chromium (single-window multi-tab)
        return by_id["embedded-chromium"]


# --- Session-owned loopback proxy authentication relay -----------------------


class LocalProxyAuthRelay:
    """Private loopback HTTP/CONNECT proxy that injects Basic auth toward Mihomo.

    Allows external Firefox/Camoufox and external Chromium processes to use a
    profile's authenticated loopback Mihomo listener with zero browser auth popup
    while preserving strict fail-closed routing (if Mihomo stops, upstream dial fails).
    """

    def __init__(self, upstream_host: str, upstream_port: int, username: str, password: str):
        self.upstream_host = upstream_host
        self.upstream_port = int(upstream_port)
        token = base64.b64encode(f"{username}:{password}".encode()).decode("ascii")
        self._auth_header = f"Proxy-Authorization: Basic {token}\r\n".encode("ascii")
        self._server: asyncio.AbstractServer | None = None
        self.port: int = 0
        self._tasks: set[asyncio.Task[Any]] = set()

    async def start(self) -> int:
        if self._server is not None:
            return self.port
        self._server = await asyncio.start_server(self._handle_client, "127.0.0.1", 0)
        sock = self._server.sockets[0] if self._server.sockets else None
        if sock is None:
            await self.close()
            raise RuntimeError("Failed to bind local proxy authentication relay")
        self.port = int(sock.getsockname()[1])
        return self.port

    async def _handle_client(
        self, client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter
    ) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._tasks.add(task)
        upstream_writer: asyncio.StreamWriter | None = None
        try:
            header_block = await asyncio.wait_for(
                client_reader.readuntil(b"\r\n\r\n"), timeout=15.0
            )
            upstream_reader, writer = await asyncio.wait_for(
                asyncio.open_connection(self.upstream_host, self.upstream_port),
                timeout=10.0,
            )
            upstream_writer = writer
            # Strip any existing Proxy-Authorization and inject our Mihomo credentials.
            lines = header_block[:-4].split(b"\r\n")
            if not lines:
                return
            filtered = [lines[0]] + [
                line for line in lines[1:] if not line.lower().startswith(b"proxy-authorization:")
            ]
            rebuilt = b"\r\n".join(filtered) + b"\r\n" + self._auth_header + b"\r\n"
            writer.write(rebuilt)
            await writer.drain()

            async def _pipe(src: asyncio.StreamReader, dst: asyncio.StreamWriter) -> None:
                try:
                    while True:
                        chunk = await src.read(65536)
                        if not chunk:
                            break
                        dst.write(chunk)
                        await dst.drain()
                except (OSError, asyncio.CancelledError):
                    pass
                finally:
                    with contextlib.suppress(Exception):
                        if dst.can_write_eof():
                            dst.write_eof()

            await asyncio.gather(
                _pipe(client_reader, writer),
                _pipe(upstream_reader, client_writer),
                return_exceptions=True,
            )
        except Exception:  # noqa: BLE001
            with contextlib.suppress(Exception):
                client_writer.write(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                await client_writer.drain()
        finally:
            if upstream_writer is not None:
                with contextlib.suppress(Exception):
                    upstream_writer.close()
                    await upstream_writer.wait_closed()
            with contextlib.suppress(Exception):
                client_writer.close()
                await client_writer.wait_closed()
            if task is not None:
                self._tasks.discard(task)

    async def close(self) -> None:
        server = self._server
        self._server = None
        if server is not None:
            server.close()
            with contextlib.suppress(Exception):
                await server.wait_closed()
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
        self._tasks.clear()


# --- External isolated browser process launcher ------------------------------


DEFAULT_GECKO_HOMEPAGE = "https://www.google.com/"

# (Camoufox property, isolation policy field, pinned seed field)
_CAMOUFOX_SEED_PROPERTIES: tuple[tuple[str, str, str], ...] = (
    ("canvas:seed", "canvas_policy", "canvas_seed"),
    ("audio:seed", "audio_policy", "audio_seed"),
    ("fonts:spacing_seed", "client_rects_policy", "client_rects_seed"),
)

_camoufox_properties_cache: dict[tuple[str, int], frozenset[str] | None] = {}


def camoufox_supported_properties(executable: str | Path | None) -> frozenset[str] | None:
    """Return the CAMOU_CONFIG keys the given Camoufox build understands.

    Each build ships ``properties.json`` listing accepted keys; entries carrying
    ``"removed"`` were dropped in that build (e.g. ``canvas:seed`` is gone since
    156.0.1-beta.32). ``None`` means the list could not be read, so callers must
    not filter on it.
    """
    if not executable:
        return None
    exe = Path(executable)
    candidates = (
        exe.parent / "properties.json",  # Linux / Windows layout
        exe.parent.parent / "Resources" / "properties.json",  # macOS .app bundle
    )
    for path in candidates:
        try:
            stamp = path.stat().st_mtime_ns
        except OSError:
            continue
        key = (str(path), stamp)
        if key in _camoufox_properties_cache:
            return _camoufox_properties_cache[key]
        try:
            entries = json.loads(path.read_text(encoding="utf-8"))
            names = frozenset(
                str(item["property"])
                for item in entries
                if isinstance(item, dict) and item.get("property") and "removed" not in item
            )
        except (OSError, ValueError, TypeError):
            names = None
        _camoufox_properties_cache[key] = names or None
        return names or None
    return None


def _camoufox_seed_value(seed_hex: Any) -> int | None:
    """Map a pinned hex seed to the non-zero uint32 Camoufox expects."""
    if not isinstance(seed_hex, str) or not seed_hex:
        return None
    try:
        value = int(seed_hex[:8], 16)
    except ValueError:
        return None
    return value or 1


def _js_pref_value(val: Any) -> str:
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, int):
        return str(val)
    return json.dumps(str(val))


def _write_firefox_user_js(
    gecko_dir: Path,
    payload: dict[str, Any],
    policy: IsolationPolicy,
    *,
    proxy_port: int | None,
) -> None:
    iso = payload.get("isolation") or {}
    pin = iso.get("pinned_fingerprint") or {}
    prefs: dict[str, bool | int | str] = dict(policy.hardening_prefs)

    # A bound node uses the loopback bridge. Unbound profiles use the OS route.
    if proxy_port:
        prefs["network.proxy.type"] = 1
        prefs["network.proxy.http"] = "127.0.0.1"
        prefs["network.proxy.http_port"] = int(proxy_port)
        prefs["network.proxy.ssl"] = "127.0.0.1"
        prefs["network.proxy.ssl_port"] = int(proxy_port)
        prefs["network.proxy.share_proxy_settings"] = True
        prefs["network.proxy.no_proxies_on"] = ""
    else:
        prefs["network.proxy.type"] = 5  # Firefox's "Use system proxy settings".

    webrtc_policy = str(iso.get("webrtc_policy") or "block").lower()
    prefs["media.peerconnection.enabled"] = webrtc_policy != "block"

    languages = iso.get("languages") or ["en-US", "en"]
    if isinstance(languages, list) and languages:
        prefs["intl.accept_languages"] = ",".join(str(x) for x in languages)

    dnt = str(iso.get("do_not_track") or "default").lower()
    if dnt == "on":
        prefs["privacy.donottrackheader.enabled"] = True
    elif dnt == "off":
        prefs["privacy.donottrackheader.enabled"] = False

    geo_mode = str(iso.get("geolocation_mode") or "follow_exit").lower()
    prefs["geo.enabled"] = geo_mode != "block"

    ua = pin.get("user_agent")
    if isinstance(ua, str) and ua.strip():
        prefs["general.useragent.override"] = ua.strip()

    # Camoufox's bundled policies.json removes every search engine and makes
    # http://127.0.0.1 the default, so a bare keyword typed in the URL bar lands on
    # "Unable to connect". Start on a real search page when no URLs are configured.
    startup_urls = payload.get("startup_urls") or []
    if isinstance(startup_urls, list) and startup_urls:
        prefs["browser.startup.homepage"] = "|".join(str(u) for u in startup_urls)
    else:
        prefs["browser.startup.homepage"] = DEFAULT_GECKO_HOMEPAGE
    prefs["browser.startup.page"] = 1

    # Suppress first-run / default-browser nag dialogs inside isolated profiles
    prefs["browser.shell.checkDefaultBrowser"] = False
    prefs["browser.startup.homepage_override.mstone"] = "ignore"
    prefs["browser.aboutwelcome.enabled"] = False

    lines = ["// Generated by Prism Browser isolation engine — do not hand-edit"]
    for key in sorted(prefs):
        lines.append(f"user_pref({json.dumps(key)}, {_js_pref_value(prefs[key])});")
    (gecko_dir / "user.js").write_text("\n".join(lines) + "\n", encoding="utf-8")


def build_camoufox_config(
    payload: dict[str, Any],
    supported_properties: frozenset[str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Build the Camoufox fingerprint config for one launch.

    Returns ``(config, unsupported)``: ``unsupported`` names requested properties the
    target build does not accept (dropped from ``config``), so callers can surface
    that e.g. canvas noise is unavailable on this Camoufox release.
    """
    iso = payload.get("isolation") or {}
    pin = iso.get("pinned_fingerprint") or {}
    os_name = str(iso.get("os") or "windows").lower()

    oscpu = (
        "Intel Mac OS X 10.15"
        if os_name == "macos"
        else "Windows NT 10.0; Win64; x64"
        if os_name == "windows"
        else "Linux x86_64"
    )
    langs = iso.get("languages") or ["en-US", "en"]
    config: dict[str, Any] = {
        "disableTheming": True,
        "showcursor": False,
        "navigator.userAgent": pin.get("user_agent"),
        "navigator.platform": pin.get("platform"),
        "navigator.oscpu": oscpu,
        "navigator.hardwareConcurrency": pin.get("hardware_concurrency"),
        "navigator.maxTouchPoints": 0,
        "navigator.language": langs[0] if langs else "en-US",
        # navigator.languages is not a Camoufox property; Gecko derives it from the
        # intl.accept_languages pref written to user.js.
        "screen.width": pin.get("screen_width"),
        "screen.height": pin.get("screen_height"),
        "screen.availWidth": pin.get("avail_width"),
        "screen.availHeight": pin.get("avail_height"),
        "screen.colorDepth": pin.get("color_depth", 24),
        "screen.pixelDepth": pin.get("color_depth", 24),
        "window.devicePixelRatio": pin.get("device_pixel_ratio", 1),
        "timezone": iso.get("timezone") or "America/Los_Angeles",
    }
    if str(iso.get("webgl_policy") or "stable_hardware") != "off":
        # Pins are stored in Chromium/ANGLE format; Gecko reports a different shape.
        gl_vendor, gl_renderer = gecko_webgl_identity(
            pin.get("webgl_vendor"), pin.get("webgl_renderer"), os_name
        )
        if gl_vendor:
            config["webGl:vendor"] = gl_vendor
        if gl_renderer:
            config["webGl:renderer"] = gl_renderer
    for prop, policy_field, seed_field in _CAMOUFOX_SEED_PROPERTIES:
        mode = str(iso.get(policy_field) or "stable_hardware")
        if mode == "off":
            continue
        if mode == "session_noise":
            config[prop] = secrets.randbits(32) or 1
        else:
            seed = _camoufox_seed_value(pin.get(seed_field))
            if seed is not None:
                config[prop] = seed
    if str(iso.get("fonts_policy") or "os_preset") != "off" and isinstance(pin.get("fonts"), list):
        config["fonts"] = pin["fonts"]
    geo = iso.get("geolocation")
    if (
        isinstance(geo, dict)
        and geo.get("latitude") is not None
        and geo.get("longitude") is not None
    ):
        config["geolocation:latitude"] = geo["latitude"]
        config["geolocation:longitude"] = geo["longitude"]
        config["geolocation:accuracy"] = geo.get("accuracy", 35.0)
    if str(iso.get("webrtc_policy") or "block") == "spoof_exit" and payload.get("exit_ip"):
        config["webrtc:ipv4"] = payload["exit_ip"]

    clean_cfg = {k: v for k, v in config.items() if v is not None}
    unsupported: list[str] = []
    if supported_properties is not None:
        unsupported = sorted(k for k in clean_cfg if k not in supported_properties)
        clean_cfg = {k: v for k, v in clean_cfg.items() if k in supported_properties}
    return clean_cfg, unsupported


def _build_camoufox_env_chunks(
    payload: dict[str, Any],
    supported_properties: frozenset[str] | None = None,
) -> dict[str, str]:
    """Serialize profile fingerprint into Camoufox's ``CAMOU_CONFIG_1..N`` env chunks."""
    clean_cfg, unsupported = build_camoufox_config(payload, supported_properties)
    if unsupported:
        logger.warning(
            "Camoufox build does not support {}; these fingerprint surfaces stay at host values",
            ", ".join(unsupported),
        )
    encoded = json.dumps(clean_cfg, separators=(",", ":"), ensure_ascii=False)
    chunk_size = 2048
    chunks: dict[str, str] = {}
    for idx in range(0, len(encoded), chunk_size):
        chunks[f"CAMOU_CONFIG_{(idx // chunk_size) + 1}"] = encoded[idx : idx + chunk_size]
    return chunks


class ExternalBrowserProcess:
    """Owns one isolated external Firefox/Camoufox or Chrome/Edge subprocess + auth relay."""

    def __init__(
        self,
        *,
        profile_id: str,
        kernel: KernelInfo,
        process: asyncio.subprocess.Process,
        relay: LocalProxyAuthRelay | None = None,
    ):
        self.profile_id = profile_id
        self.kernel = kernel
        self.process = process
        self.relay = relay
        self._closed = False

    @property
    def pid(self) -> int | None:
        return self.process.pid

    async def wait(self) -> int:
        return await self.process.wait()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        pid = self.process.pid
        if self.process.returncode is None and pid is not None:
            try:
                proc = psutil.Process(pid)
                children = proc.children(recursive=True)
                for child in children:
                    with contextlib.suppress(psutil.Error):
                        child.terminate()
                with contextlib.suppress(psutil.Error):
                    proc.terminate()
                try:
                    await asyncio.wait_for(self.process.wait(), timeout=5.0)
                except asyncio.TimeoutError:
                    for child in children:
                        with contextlib.suppress(psutil.Error):
                            child.kill()
                    with contextlib.suppress(psutil.Error):
                        proc.kill()
                    with contextlib.suppress(Exception):
                        await asyncio.wait_for(self.process.wait(), timeout=2.0)
            except psutil.NoSuchProcess:
                pass
            except Exception as exc:  # noqa: BLE001
                logger.warning(f"Error terminating external kernel for {self.profile_id}: {exc}")
        if self.relay is not None:
            await self.relay.close()


async def launch_external_kernel(
    *,
    profile_id: str,
    profile_dir: Path,
    kernel: KernelInfo,
    payload: dict[str, Any],
    policy: IsolationPolicy,
) -> ExternalBrowserProcess:
    """Spawn a strictly isolated external Firefox/Camoufox or Chromium browser process."""
    if not kernel.executable_path:
        raise KernelUnavailableError(
            "kernel_missing_path", f"内核「{kernel.name}」缺少可执行文件路径。"
        )
    exe = Path(kernel.executable_path)
    ok, err = validate_kernel_executable(exe)
    if not ok:
        raise KernelUnavailableError("kernel_invalid", err or f"内核「{kernel.name}」无法运行。")

    profile_dir = profile_dir.resolve()
    reject_reparse_paths(profile_dir)
    runtime_tmp = profile_dir / ".runtime" / "tmp"
    runtime_tmp.mkdir(parents=True, exist_ok=True)

    # Start session-owned loopback proxy auth relay when proxy requires authentication.
    proxy = payload.get("proxy")
    relay: LocalProxyAuthRelay | None = None
    effective_proxy_port: int | None = None
    if isinstance(proxy, dict) and proxy.get("port"):
        host = str(proxy.get("host") or "127.0.0.1")
        port = int(proxy["port"])
        username = str(proxy.get("username") or "")
        password = str(proxy.get("password") or "")
        if username or password:
            relay = LocalProxyAuthRelay(host, port, username, password)
            effective_proxy_port = await relay.start()
        else:
            effective_proxy_port = port

    iso = payload.get("isolation") or {}
    startup_urls = [str(u) for u in (payload.get("startup_urls") or []) if isinstance(u, str)]

    env = os.environ.copy()
    if effective_proxy_port is not None:
        for key in _SCRUBBED_PROXY_ENV_KEYS:
            env.pop(key, None)
    env["TMPDIR"] = str(runtime_tmp)
    env["TEMP"] = str(runtime_tmp)
    env["TMP"] = str(runtime_tmp)
    # External Chromium is a native-identity compatibility path. Do not transplant
    # the synthetic profile's timezone, language, UA, or hardware into real Chrome.
    # An inherited host TZ is left intact; Gecko keeps its existing profile policy.
    if kernel.family == "firefox" and iso.get("timezone"):
        env["TZ"] = str(iso["timezone"])

    try:
        if kernel.family == "firefox":
            gecko_dir = profile_dir / "gecko-profile"
            if not gecko_dir.exists():
                create_private_directory(gecko_dir)
            else:
                protect_path(gecko_dir)
            _write_firefox_user_js(gecko_dir, payload, policy, proxy_port=effective_proxy_port)
            if kernel.brand == "camoufox":
                env.update(
                    _build_camoufox_env_chunks(
                        payload, camoufox_supported_properties(kernel.executable_path)
                    )
                )
            args = [str(exe), "-no-remote", "-profile", str(gecko_dir), *startup_urls]
        else:
            chrome_dir = profile_dir / "chromium-external"
            if not chrome_dir.exists():
                create_private_directory(chrome_dir)
            else:
                protect_path(chrome_dir)
            win_size = iso.get("window_size") or [1366, 860]
            w = (
                int(win_size[0])
                if isinstance(win_size, (list, tuple)) and len(win_size) >= 2
                else 1366
            )
            h = (
                int(win_size[1])
                if isinstance(win_size, (list, tuple)) and len(win_size) >= 2
                else 860
            )
            args = [
                str(exe),
                f"--user-data-dir={chrome_dir}",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-quic",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--disable-features=AsyncDns,DnsOverHttps,WebRtcHideLocalIpsWithMdns",
                f"--window-size={w},{h}",
            ]
            if effective_proxy_port:
                args.append(f"--proxy-server=http://127.0.0.1:{effective_proxy_port}")
                args.append("--proxy-bypass-list=<-loopback>")
                args.append("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1")
            args.extend(startup_urls)

        process = await asyncio.create_subprocess_exec(
            *args,
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        logger.info(
            f"Launched external kernel {kernel.id} ({kernel.family}/{kernel.brand}) "
            f"for profile {profile_id} (pid={process.pid})"
        )
        return ExternalBrowserProcess(
            profile_id=profile_id,
            kernel=kernel,
            process=process,
            relay=relay,
        )
    except BaseException:
        if relay is not None:
            await relay.close()
        raise
