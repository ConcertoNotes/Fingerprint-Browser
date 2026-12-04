"""Isolation allocator, curated Chrome preset filter, and Electron session compiler."""

from __future__ import annotations

import random
import re
import sys
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

from .. import geoip
from ..fs_permissions import create_private_directory, protect_path, reject_reparse_paths
from .chrome_presets import (
    DEFAULT_CHROME_MAJOR,
    DEFAULT_FIREFOX_MAJOR,
    build_kernel_user_agent,
    build_pinned_fingerprint,
    get_chrome_preset,
    list_chrome_presets,
    normalize_kernel_choice,
    normalize_pinned_fingerprint,
    os_version_label,
    preset_from_curated,
)
from .models import (
    ProfileIsolation,
    compute_fingerprint_hash,
    compute_hardware_signature,
    compute_preset_hash,
)
from .policy import BUILTIN_POLICY, IsolationPolicy

_COUNTRY_LANGUAGES: dict[str, list[str]] = {
    "US": ["en-US", "en"],
    "GB": ["en-GB", "en"],
    "CA": ["en-CA", "en"],
    "AU": ["en-AU", "en"],
    "SG": ["en-SG", "en"],
    "JP": ["ja-JP", "ja", "en-US"],
    "KR": ["ko-KR", "ko", "en-US"],
    "DE": ["de-DE", "de", "en"],
    "FR": ["fr-FR", "fr", "en"],
    "ES": ["es-ES", "es", "en"],
    "IT": ["it-IT", "it", "en"],
    "NL": ["nl-NL", "nl", "en"],
    "BR": ["pt-BR", "pt", "en"],
    "TW": ["zh-TW", "zh", "en"],
    "HK": ["zh-HK", "zh", "en"],
    "CN": ["zh-CN", "zh", "en"],
}

_CHROME_UA_RE = re.compile(r"Chrome/(\d+)")


def host_os() -> Literal["macos", "windows", "linux"]:
    """This computer's OS in profile terms: windows, macos, or linux."""
    if sys.platform == "darwin":
        return "macos"
    if sys.platform.startswith("win"):
        return "windows"
    return "linux"


def _target_chrome_major(policy: IsolationPolicy) -> int:
    return policy.recommended_chrome_major or DEFAULT_CHROME_MAJOR


def _target_firefox_major(policy: IsolationPolicy) -> int:
    return policy.recommended_camoufox_major or DEFAULT_FIREFOX_MAJOR


def _target_major_for_kernel(policy: IsolationPolicy, kernel_family: str) -> int:
    if str(kernel_family).lower() == "firefox":
        return _target_firefox_major(policy)
    return _target_chrome_major(policy)


def _preset_passes_filters(
    preset: dict[str, Any], policy: IsolationPolicy, kernel_family: str = "chromium"
) -> bool:
    filters = policy.preset_filters
    width = preset.get("screen_width")
    height = preset.get("screen_height")
    if not isinstance(width, int) or not isinstance(height, int):
        return False
    if width < filters.min_width or height < filters.min_height:
        return False

    cores = preset.get("hardware_concurrency")
    if isinstance(cores, int) and cores < filters.min_cores:
        return False

    renderer = str(preset.get("webgl_renderer") or "").lower()
    if any(blocked.lower() in renderer for blocked in filters.blocked_renderers):
        return False

    ua = str(preset.get("user_agent") or "")
    if str(kernel_family).lower() != "firefox":
        match = _CHROME_UA_RE.search(ua)
        if match and int(match.group(1)) < filters.min_chrome_major:
            return False

    return True


def _raw_preset_entries(
    os_name: str | None,
    policy: IsolationPolicy,
    *,
    kernel_family: str = "chromium",
    kernel_brand: str | None = None,
    kernel_version: int | None = None,
) -> list[tuple[str, str, str, dict[str, Any]]]:
    """Return ``(preset_id, os_name, source, canonical_preset)`` tuples across cloud + built-in pools."""
    entries: list[tuple[str, str, str, dict[str, Any]]] = []
    wanted = {os_name.lower()} if os_name else {"macos", "windows", "linux"}
    family, brand = normalize_kernel_choice(kernel_family, kernel_brand)
    major = int(kernel_version or _target_major_for_kernel(policy, family))

    for idx, raw_curated in enumerate(policy.curated_presets):
        c_os = str(raw_curated.get("os") or "").lower()
        if c_os not in wanted:
            continue
        pid = str(raw_curated.get("id") or f"cloud:{c_os}:{idx}")
        normalized = preset_from_curated(raw_curated, pid)
        normalized["user_agent"] = build_kernel_user_agent(
            c_os, kernel_family=family, kernel_brand=brand, kernel_version=major
        )
        normalized["chrome_major"] = major
        normalized["kernel_family"] = family
        normalized["kernel_brand"] = brand
        normalized["kernel_version"] = major
        entries.append((pid, c_os, "cloud", normalized))

    for name in ("macos", "windows", "linux"):
        if name not in wanted:
            continue
        for preset in list_chrome_presets(name):
            preset["user_agent"] = build_kernel_user_agent(
                name, kernel_family=family, kernel_brand=brand, kernel_version=major
            )
            preset["chrome_major"] = major
            preset["kernel_family"] = family
            preset["kernel_brand"] = brand
            preset["kernel_version"] = major
            entries.append((preset["id"], name, "builtin", preset))

    return entries


def _lookup_raw_preset(
    preset_id: str,
    policy: IsolationPolicy,
    *,
    kernel_family: str = "chromium",
    kernel_brand: str | None = None,
    kernel_version: int | None = None,
) -> tuple[str, dict[str, Any]] | None:
    """Resolve a preset ID against curated cloud presets first, then built-in presets."""
    family, brand = normalize_kernel_choice(kernel_family, kernel_brand)
    major = int(kernel_version or _target_major_for_kernel(policy, family))
    for idx, raw_curated in enumerate(policy.curated_presets):
        c_os = str(raw_curated.get("os") or "").lower()
        cid = str(raw_curated.get("id") or f"cloud:{c_os}:{idx}")
        if cid == preset_id and c_os in {"macos", "windows", "linux"}:
            normalized = preset_from_curated(raw_curated, cid)
            normalized["user_agent"] = build_kernel_user_agent(
                c_os, kernel_family=family, kernel_brand=brand, kernel_version=major
            )
            normalized["chrome_major"] = major
            normalized["kernel_family"] = family
            normalized["kernel_brand"] = brand
            normalized["kernel_version"] = major
            return c_os, normalized

    found = get_chrome_preset(preset_id)
    if found is not None:
        os_name = str(found["os"])
        found["user_agent"] = build_kernel_user_agent(
            os_name, kernel_family=family, kernel_brand=brand, kernel_version=major
        )
        found["chrome_major"] = major
        found["kernel_family"] = family
        found["kernel_brand"] = brand
        found["kernel_version"] = major
        return os_name, found
    return None


def list_filtered_presets(
    os_name: str | None = None,
    policy: IsolationPolicy = BUILTIN_POLICY,
    used_hashes: set[str] | None = None,
    *,
    used_preset_ids: set[str] | None = None,
    used_signatures: set[str] | None = None,
    kernel_family: str = "chromium",
    kernel_brand: str | None = None,
    kernel_version: int | None = None,
    os_version: str | None = None,
    architecture: str | None = None,
) -> list[dict[str, Any]]:
    """List quality-filtered real desktop device presets annotated with ``in_use``."""
    hashes = used_hashes or set()
    preset_ids = used_preset_ids or set()
    signatures = used_signatures or set()
    family, brand = normalize_kernel_choice(kernel_family, kernel_brand)

    results: list[dict[str, Any]] = []
    for preset_id, p_os, source, preset in _raw_preset_entries(
        os_name,
        policy,
        kernel_family=family,
        kernel_brand=brand,
        kernel_version=kernel_version,
    ):
        if not _preset_passes_filters(preset, policy, kernel_family=family):
            continue
        if os_version and str(preset.get("platform_version") or "") != os_version:
            if p_os == "windows" and os_version.startswith("10."):
                if not str(preset.get("platform_version") or "").startswith("10."):
                    continue
            elif p_os == "windows" and os_version.startswith("15."):
                if str(preset.get("platform_version") or "").startswith("10."):
                    continue
        if architecture and str(preset.get("architecture") or "").lower() != architecture.lower():
            continue
        fp_hash = compute_preset_hash(preset)
        hw_sig = compute_hardware_signature(preset)
        in_use = (
            preset_id in preset_ids
            or (bool(fp_hash) and fp_hash in hashes)
            or (bool(hw_sig) and hw_sig in signatures)
        )
        p_ver = str(preset.get("platform_version") or "")
        p_arch = str(preset.get("architecture") or "")
        results.append(
            {
                "id": preset_id,
                "os": p_os,
                "os_version": p_ver,
                "architecture": p_arch,
                "os_label": os_version_label(p_os, p_ver, p_arch),
                "source": source,
                "screen": f"{preset['screen_width']}x{preset['screen_height']}",
                "device_pixel_ratio": preset.get("device_pixel_ratio", 1),
                "hardware_concurrency": preset["hardware_concurrency"],
                "device_memory": preset.get("device_memory", 8),
                "gpu": preset["webgl_renderer"],
                "vendor": preset["webgl_vendor"],
                "user_agent": preset["user_agent"],
                "kernel_family": family,
                "kernel_brand": brand,
                "kernel_version": preset.get("kernel_version"),
                "fingerprint_hash": fp_hash,
                "hardware_signature": hw_sig,
                "in_use": in_use,
            }
        )
    return results


def _default_window_for_pin(pin: dict[str, Any]) -> tuple[int, int]:
    width = pin.get("avail_width") or pin.get("screen_width")
    height = pin.get("avail_height") or pin.get("screen_height")
    if isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0:
        win_w = min(1366, max(1024, width - 40)) if width >= 1064 else width
        win_h = min(860, max(680, height - 80)) if height >= 760 else height
        return (win_w, win_h)
    return (1366, 860)


def _clean_startup_urls(raw_urls: list[str] | None) -> list[str]:
    if not raw_urls:
        return []
    cleaned: list[str] = []
    for item in raw_urls:
        if not isinstance(item, str):
            continue
        text = item.strip()
        if not text:
            continue
        if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", text):
            text = f"https://{text}"
        if text.lower().startswith(("http://", "https://")) and text not in cleaned:
            cleaned.append(text[:1024])
        if len(cleaned) >= 12:
            break
    return cleaned


def _clean_geolocation(raw_geo: dict[str, Any] | None) -> dict[str, float] | None:
    if not isinstance(raw_geo, dict):
        return None
    lat = raw_geo.get("latitude", raw_geo.get("lat"))
    lon = raw_geo.get("longitude", raw_geo.get("lon"))
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return None
    if not (-90.0 <= float(lat) <= 90.0 and -180.0 <= float(lon) <= 180.0):
        return None
    acc = raw_geo.get("accuracy", 35.0)
    accuracy = float(acc) if isinstance(acc, (int, float)) and float(acc) > 0 else 35.0
    return {
        "latitude": round(float(lat), 6),
        "longitude": round(float(lon), 6),
        "accuracy": round(min(10000.0, accuracy), 1),
    }


def allocate_isolation(
    os_choice: str | None = None,
    tier: Literal["strict", "standard"] | None = None,
    existing_hashes: set[str] | None = None,
    policy: IsolationPolicy = BUILTIN_POLICY,
    preset_id: str | None = None,
    *,
    existing_preset_ids: set[str] | None = None,
    existing_signatures: set[str] | None = None,
    exclude_preset_ids: set[str] | None = None,
    kernel_family: Literal["chromium", "firefox"] | None = None,
    kernel_brand: Literal["chrome", "edge", "firefox", "camoufox"] | None = None,
    kernel_version: int | None = None,
    kernel_id: str | None = None,
    os_version: str | None = None,
    architecture: Literal["x86", "arm"] | None = None,
    webrtc_policy: Literal["block", "spoof_exit", "forward", "real"] | None = None,
    canvas_policy: Literal["stable_hardware", "session_noise", "off"] | None = None,
    webgl_policy: Literal["stable_hardware", "session_noise", "off"] | None = None,
    audio_policy: Literal["stable_hardware", "session_noise", "off"] | None = None,
    client_rects_policy: Literal["stable_hardware", "session_noise", "off"] | None = None,
    fonts_policy: Literal["os_preset", "custom", "off"] | None = None,
    media_devices_policy: Literal["spoof", "real", "block"] | None = None,
    speech_voices_policy: Literal["os_preset", "off"] | None = None,
    locale_mode: Literal["fixed", "follow_exit"] | None = None,
    languages: list[str] | None = None,
    timezone_mode: Literal["fixed", "follow_exit"] | None = None,
    timezone: str | None = None,
    geolocation_mode: Literal["follow_exit", "custom", "prompt", "block"] | None = None,
    geolocation: dict[str, Any] | None = None,
    do_not_track: Literal["default", "on", "off"] | None = None,
    port_scan_protection: bool | None = None,
    port_scan_allowlist: list[int] | None = None,
    device_name: str | None = None,
    mac_address: str | None = None,
    startup_urls: list[str] | None = None,
    install_webrtc_guard: bool | None = None,
    window_size: tuple[int, int] | None = None,
    fingerprint_overrides: dict[str, Any] | None = None,
) -> ProfileIsolation:
    """Allocate and immediately pin a deduplicated real-device ``ProfileIsolation``."""
    used_hashes = set(existing_hashes or ())
    used_presets = set(existing_preset_ids or ())
    used_sigs = set(existing_signatures or ())
    excluded = set(exclude_preset_ids or ())

    chosen_os = (os_choice or host_os()).lower()
    if chosen_os not in {"macos", "windows", "linux"}:
        raise ValueError(f"Unsupported operating system: {os_choice!r}")

    family, brand = normalize_kernel_choice(kernel_family, kernel_brand)
    chosen_major = int(kernel_version or _target_major_for_kernel(policy, family))
    chosen_tier: Literal["strict", "standard"] = tier or policy.default_tier
    chosen_webrtc: Literal["block", "spoof_exit", "forward", "real"] = (
        webrtc_policy or policy.default_webrtc_policy
    )
    chosen_canvas: Literal["stable_hardware", "session_noise", "off"] = (
        canvas_policy or policy.default_canvas_policy
    )
    chosen_webgl: Literal["stable_hardware", "session_noise", "off"] = (
        webgl_policy or "stable_hardware"
    )
    chosen_audio: Literal["stable_hardware", "session_noise", "off"] = (
        audio_policy or "stable_hardware"
    )
    chosen_rects: Literal["stable_hardware", "session_noise", "off"] = (
        client_rects_policy or "stable_hardware"
    )
    chosen_fonts_policy: Literal["os_preset", "custom", "off"] = fonts_policy or "os_preset"
    chosen_media_policy: Literal["spoof", "real", "block"] = media_devices_policy or "spoof"
    chosen_speech_policy: Literal["os_preset", "off"] = speech_voices_policy or "os_preset"
    chosen_locale_mode: Literal["fixed", "follow_exit"] = locale_mode or policy.default_locale_mode
    chosen_languages = list(languages) if languages else list(policy.default_languages)
    chosen_tz_mode: Literal["fixed", "follow_exit"] = timezone_mode or policy.default_timezone_mode
    if timezone is not None:
        chosen_tz: str | None = timezone
    elif chosen_tz_mode == "fixed":
        chosen_tz = policy.default_timezone
    else:
        chosen_tz = None
    chosen_geo_mode: Literal["follow_exit", "custom", "prompt", "block"] = (
        geolocation_mode or "follow_exit"
    )
    chosen_geo = _clean_geolocation(geolocation) if chosen_geo_mode == "custom" else None
    chosen_dnt: Literal["default", "on", "off"] = do_not_track or "default"
    chosen_port_scan = True if port_scan_protection is None else bool(port_scan_protection)
    chosen_allowlist = [
        int(p) for p in (port_scan_allowlist or []) if isinstance(p, int) and 1 <= p <= 65535
    ][:32]
    chosen_startup = _clean_startup_urls(startup_urls)
    chosen_guard = (
        policy.install_webrtc_guard if install_webrtc_guard is None else bool(install_webrtc_guard)
    )

    ov = dict(fingerprint_overrides or {})
    selected_preset_id: str | None = None
    pinned: dict[str, Any] = {}
    fp_hash = ""

    def _build_pin(raw_preset: dict[str, Any]) -> dict[str, Any]:
        return build_pinned_fingerprint(
            raw_preset,
            chrome_major=chosen_major,
            kernel_family=family,
            kernel_brand=brand,
            kernel_version=chosen_major,
            os_version=os_version,
            architecture=architecture,
            user_agent=ov.get("user_agent"),
            screen_width=ov.get("screen_width"),
            screen_height=ov.get("screen_height"),
            device_pixel_ratio=ov.get("device_pixel_ratio"),
            hardware_concurrency=ov.get("hardware_concurrency"),
            device_memory=ov.get("device_memory"),
            webgl_vendor=ov.get("webgl_vendor"),
            webgl_renderer=ov.get("webgl_renderer"),
            fonts=ov.get("fonts"),
            device_name=device_name or ov.get("device_name"),
            mac_address=mac_address or ov.get("mac_address"),
            media_devices=ov.get("media_devices"),
        )

    if preset_id is not None:
        looked_up = _lookup_raw_preset(
            preset_id,
            policy,
            kernel_family=family,
            kernel_brand=brand,
            kernel_version=chosen_major,
        )
        if looked_up is None:
            raise ValueError(f"Unknown fingerprint preset: {preset_id}")
        resolved_os, raw_preset = looked_up
        chosen_os = resolved_os
        selected_preset_id = preset_id
        pinned = _build_pin(raw_preset)
        fp_hash = compute_fingerprint_hash(pinned)
    else:
        candidates = list_filtered_presets(
            chosen_os,
            policy,
            used_hashes=used_hashes,
            used_preset_ids=used_presets,
            used_signatures=used_sigs,
            kernel_family=family,
            kernel_brand=brand,
            kernel_version=chosen_major,
            os_version=os_version,
            architecture=architecture,
        )
        if not candidates and (os_version or architecture):
            candidates = list_filtered_presets(
                chosen_os,
                policy,
                used_hashes=used_hashes,
                used_preset_ids=used_presets,
                used_signatures=used_sigs,
                kernel_family=family,
                kernel_brand=brand,
                kernel_version=chosen_major,
            )
        if not candidates:
            for pid, p_os, source, raw in _raw_preset_entries(
                chosen_os,
                policy,
                kernel_family=family,
                kernel_brand=brand,
                kernel_version=chosen_major,
            ):
                candidates.append(
                    {
                        "id": pid,
                        "os": p_os,
                        "source": source,
                        "fingerprint_hash": compute_preset_hash(raw),
                        "hardware_signature": compute_hardware_signature(raw),
                        "in_use": pid in used_presets,
                    }
                )

        unused = [c for c in candidates if not c["in_use"] and c["id"] not in excluded]
        fallback = [c for c in candidates if c["id"] not in excluded] or candidates

        curated_unused = [c for c in unused if c.get("source") == "cloud"]
        builtin_unused = [c for c in unused if c.get("source") != "cloud"]
        random.shuffle(curated_unused)
        random.shuffle(builtin_unused)
        ordered = curated_unused + builtin_unused
        if not ordered:
            shuffled_fb = list(fallback)
            random.shuffle(shuffled_fb)
            ordered = shuffled_fb

        for candidate in ordered[:32]:
            looked_up = _lookup_raw_preset(
                candidate["id"],
                policy,
                kernel_family=family,
                kernel_brand=brand,
                kernel_version=chosen_major,
            )
            if looked_up is None:
                continue
            _, raw_preset = looked_up
            attempt_pin = _build_pin(raw_preset)
            attempt_hash = compute_fingerprint_hash(attempt_pin)
            selected_preset_id = candidate["id"]
            pinned = attempt_pin
            fp_hash = attempt_hash
            if attempt_hash not in used_hashes:
                break

    final_window = window_size or _default_window_for_pin(pinned)
    final_os_version = os_version or (
        str(pinned.get("platform_version")) if pinned.get("platform_version") else None
    )
    final_arch = architecture or (
        "arm" if str(pinned.get("architecture") or "").lower() == "arm" else "x86"
    )

    return ProfileIsolation(
        isolation_version=1,
        policy_version=policy.policy_version,
        tier=chosen_tier,
        kernel_family=family,
        kernel_brand=brand,
        kernel_version=kernel_version,
        kernel_id=kernel_id,
        os=chosen_os,  # type: ignore[arg-type]
        os_version=final_os_version,
        architecture=final_arch,  # type: ignore[arg-type]
        preset_id=selected_preset_id,
        webrtc_policy=chosen_webrtc,
        canvas_policy=chosen_canvas,
        webgl_policy=chosen_webgl,
        audio_policy=chosen_audio,
        client_rects_policy=chosen_rects,
        fonts_policy=chosen_fonts_policy,
        media_devices_policy=chosen_media_policy,
        speech_voices_policy=chosen_speech_policy,
        locale_mode=chosen_locale_mode,
        languages=chosen_languages,
        timezone_mode=chosen_tz_mode,
        timezone=chosen_tz,
        geolocation_mode=chosen_geo_mode,
        geolocation=chosen_geo,
        do_not_track=chosen_dnt,
        port_scan_protection=chosen_port_scan,
        port_scan_allowlist=chosen_allowlist,
        device_name=pinned.get("device_name"),
        mac_address=pinned.get("mac_address"),
        startup_urls=chosen_startup,
        install_webrtc_guard=chosen_guard,
        window_size=final_window,
        pinned_fingerprint=pinned,
        fingerprint_hash=fp_hash,
    )


def ensure_profile_runtime_dirs(profile_dir: Path) -> dict[str, Path]:
    """Ensure private ``0700`` profile directory and isolated ``.runtime`` subdirectories."""
    profile_dir = profile_dir.resolve()
    reject_reparse_paths(profile_dir)
    if not profile_dir.exists():
        create_private_directory(profile_dir)
    else:
        protect_path(profile_dir)

    runtime_dir = profile_dir / ".runtime"
    tmp_dir = runtime_dir / "tmp"
    cache_dir = runtime_dir / "cache"
    config_dir = runtime_dir / "config"
    for directory in (runtime_dir, tmp_dir, cache_dir, config_dir):
        if not directory.exists():
            create_private_directory(directory)
        else:
            protect_path(directory)

    return {
        "runtime": runtime_dir,
        "tmp": tmp_dir,
        "cache": cache_dir,
        "config": config_dir,
    }


def _languages_for_exit_country(country_iso: str | None, fallback: list[str]) -> list[str]:
    if not country_iso:
        return list(fallback)
    return list(_COUNTRY_LANGUAGES.get(country_iso.upper(), fallback))


def _proxy_payload(profile: Any, network: Any) -> dict[str, Any] | None:
    if network is not None and getattr(network, "listener", None) is not None:
        listener = network.listener
        port = int(listener.port)
        return {
            "server": f"http://127.0.0.1:{port}",
            "host": "127.0.0.1",
            "port": port,
            "username": listener.username,
            "password": listener.password,
        }
    manual = getattr(profile, "proxy", None)
    if manual is not None:
        parsed = urlsplit(f"//{manual.server}")
        host = parsed.hostname or manual.server
        port = parsed.port or 0
        scheme = manual.type.value if hasattr(manual.type, "value") else str(manual.type)
        return {
            "server": f"{scheme}://{manual.server}",
            "host": host,
            "port": port,
            "username": manual.username,
            "password": manual.password,
        }
    return None


def compile_session_payload(
    profile: Any,
    isolation: ProfileIsolation,
    policy: IsolationPolicy,
    network: Any = None,
    *,
    exit_ip: str | None = None,
    exit_country: str | None = None,
    exit_city: str | None = None,
    include_proxy_secrets: bool = True,
    kernel_descriptor: dict[str, Any] | None = None,
    launch_mode: Literal["embedded", "external"] = "embedded",
    process_id: int | None = None,
) -> dict[str, Any]:
    """Build the Electron ``WebContentsView`` + CDP or External Kernel session descriptor."""
    family, brand = normalize_kernel_choice(isolation.kernel_family, isolation.kernel_brand)
    major = int(isolation.kernel_version or _target_major_for_kernel(policy, family))
    raw_pin = dict(isolation.pinned_fingerprint or getattr(profile, "fingerprint", None) or {})
    pinned = normalize_pinned_fingerprint(
        raw_pin,
        os_hint=isolation.os,
        chrome_major=major,
        kernel_family=family,
        kernel_brand=brand,
        kernel_version=isolation.kernel_version,
    )
    if isolation.os_version:
        pinned["platform_version"] = isolation.os_version
    if isolation.architecture:
        pinned["architecture"] = isolation.architecture
    if isolation.device_name:
        pinned["device_name"] = isolation.device_name
    if isolation.mac_address:
        pinned["mac_address"] = isolation.mac_address

    # Respect explicit browser_settings.hardware_concurrency override if set.
    bs = getattr(profile, "browser_settings", None)
    if (
        bs is not None
        and isinstance(bs.hardware_concurrency, int)
        and bs.hardware_concurrency > 0
        and bs.hardware_concurrency != pinned.get("hardware_concurrency")
    ):
        pinned["hardware_concurrency"] = bs.hardware_concurrency

    geo_record = geoip.lookup(exit_ip) if exit_ip else None

    # Timezone: fixed Los Angeles by default; follow exit GeoIP when dynamic.
    if isolation.timezone_mode == "fixed":
        resolved_tz = isolation.timezone or policy.default_timezone
    else:
        geo_tz = geo_record.timezone if (geo_record and geo_record.timezone) else None
        resolved_tz = geo_tz or policy.default_timezone

    # Languages: fixed en-US by default; follow exit country when dynamic.
    if isolation.locale_mode == "follow_exit":
        resolved_languages = _languages_for_exit_country(
            exit_country, isolation.languages or policy.default_languages
        )
    else:
        resolved_languages = list(isolation.languages or policy.default_languages)

    # Geolocation coordinates
    resolved_geo: dict[str, float] | None = None
    if isolation.geolocation_mode == "custom" and isinstance(isolation.geolocation, dict):
        resolved_geo = _clean_geolocation(isolation.geolocation)
    elif isolation.geolocation_mode == "follow_exit" and geo_record is not None:
        if geo_record.latitude is not None and geo_record.longitude is not None:
            resolved_geo = {
                "latitude": round(float(geo_record.latitude), 6),
                "longitude": round(float(geo_record.longitude), 6),
                "accuracy": 35.0,
            }

    proxy = _proxy_payload(profile, network)
    if proxy is not None and not include_proxy_secrets:
        proxy = {
            "server": proxy["server"],
            "host": proxy["host"],
            "port": proxy["port"],
        }

    fp_hash = isolation.fingerprint_hash or compute_fingerprint_hash(pinned)
    kernel_info = dict(kernel_descriptor or {})
    kernel_info.setdefault("id", isolation.kernel_id or "embedded-chromium")
    kernel_info.setdefault("family", family)
    kernel_info.setdefault("brand", brand)
    kernel_info.setdefault("version", isolation.kernel_version)
    kernel_info.setdefault("launch_mode", launch_mode)

    return {
        "profile_id": profile.id,
        "status": "ready",
        "launch_mode": launch_mode,
        "process_id": process_id,
        "kernel": kernel_info,
        "startup_urls": list(isolation.startup_urls),
        "proxy": proxy,
        "exit_ip": exit_ip,
        "exit_country": exit_country,
        "exit_city": exit_city,
        "isolation": {
            "os": isolation.os,
            "os_version": isolation.os_version or pinned.get("platform_version"),
            "architecture": isolation.architecture or pinned.get("architecture"),
            "tier": isolation.tier,
            "kernel_family": family,
            "kernel_brand": brand,
            "kernel_version": isolation.kernel_version,
            "kernel_id": isolation.kernel_id,
            "timezone": resolved_tz,
            "languages": resolved_languages,
            "webrtc_policy": isolation.webrtc_policy,
            "canvas_policy": isolation.canvas_policy,
            "webgl_policy": isolation.webgl_policy,
            "audio_policy": isolation.audio_policy,
            "client_rects_policy": isolation.client_rects_policy,
            "fonts_policy": isolation.fonts_policy,
            "media_devices_policy": isolation.media_devices_policy,
            "speech_voices_policy": isolation.speech_voices_policy,
            "geolocation_mode": isolation.geolocation_mode,
            "geolocation": resolved_geo,
            "do_not_track": isolation.do_not_track,
            "port_scan_protection": isolation.port_scan_protection,
            "port_scan_allowlist": list(isolation.port_scan_allowlist),
            "device_name": isolation.device_name or pinned.get("device_name"),
            "mac_address": isolation.mac_address or pinned.get("mac_address"),
            "window_size": [isolation.window_size[0], isolation.window_size[1]],
            "fingerprint_hash": fp_hash,
            "policy_version": isolation.policy_version,
            "pinned_fingerprint": pinned,
        },
    }
