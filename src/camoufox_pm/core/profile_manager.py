"""Browser profile manager powered by the rewritten isolation engine."""

from __future__ import annotations

import asyncio
import shutil
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

from loguru import logger

from camoufox_pm.config import get_settings

from . import profile_archive, proxy_check
from .browser_session import BrowserSessionManager
from .database import StaleWriteError, StorageManager
from .isolation import (
    DEFAULT_CHROME_MAJOR,
    DEFAULT_FIREFOX_MAJOR,
    IsolationPolicy,
    ProfileIsolation,
    align_firefox_user_agent,
    allocate_isolation,
    browser_major,
    build_kernel_user_agent,
    compile_session_payload,
    compute_fingerprint_hash,
    compute_hardware_signature,
    ensure_profile_runtime_dirs,
    isolation_from_legacy_row,
    list_filtered_presets,
    load_active_policy,
    normalize_kernel_choice,
    normalize_pinned_fingerprint,
    parse_isolation,
    pinned_os,
    refresh_chrome_version,
    summarize_isolation,
)
from .isolation import audit_profile as run_isolation_audit
from .isolation.chrome_presets import pin_cores, pin_screen
from .kernels import KernelRegistry, launch_external_kernel
from .leases import ProfileLocked, make_lease_holder
from .models import (
    BrowserSettings,
    Profile,
    ProfileGroup,
    ProfileStatus,
    ProxyConfig,
    UsageStats,
    WebRTCMode,
    generate_profile_id,
    normalize_tags,
)
from .network_adapter import NetworkAdapter
from .network_binding import NodeUnavailable
from .network_catalog import NetworkCatalog
from .network_catalog import now as network_now
from .network_probe import NetworkProbe
from .process_lock import profile_lock
from .profile_operations import (
    copy_profile_data,
    profile_data_path,
    profile_operation,
    run_file_operation,
)


class ExitIpDriftError(RuntimeError):
    """Raised when a bound profile's live exit IP or country changed since its last launch."""

    def __init__(
        self,
        *,
        previous_ip: str | None,
        previous_country: str | None,
        current_ip: str | None,
        current_country: str | None,
        country_changed: bool,
    ):
        self.previous_ip = previous_ip
        self.previous_country = previous_country
        self.current_ip = current_ip
        self.current_country = current_country
        self.country_changed = country_changed
        prev_label = f"{previous_ip or '?'} ({previous_country or '??'})"
        curr_label = f"{current_ip or '?'} ({current_country or '??'})"
        super().__init__(
            f"Exit IP changed from {prev_label} to {curr_label}. "
            "Confirm launch to proceed or switch back to the original node."
        )

    def to_detail(self) -> dict[str, Any]:
        return {
            "previous_ip": self.previous_ip,
            "previous_country": self.previous_country,
            "current_ip": self.current_ip,
            "current_country": self.current_country,
            "country_changed": self.country_changed,
        }


def _sync_browser_settings_from_isolation(
    bs: BrowserSettings,
    iso: ProfileIsolation,
    *,
    explicit_bs_keys: set[str] | None = None,
) -> BrowserSettings:
    """Keep legacy ``BrowserSettings`` mirror fields coherent with ``ProfileIsolation``."""
    explicit = explicit_bs_keys or set()
    pin = iso.pinned_fingerprint or {}
    bs.os = iso.os
    if "languages" not in explicit:
        bs.languages = list(iso.languages)
    if "timezone" not in explicit:
        bs.timezone = iso.timezone if iso.timezone_mode == "fixed" else None
    if "webrtc_mode" not in explicit:
        bs.webrtc_mode = WebRTCMode.NONE if iso.webrtc_policy == "block" else WebRTCMode.REPLACE
    if "stable_canvas" not in explicit:
        bs.stable_canvas = iso.canvas_policy == "stable_hardware"
    if "window_width" not in explicit:
        bs.window_width = iso.window_size[0]
    if "window_height" not in explicit:
        bs.window_height = iso.window_size[1]
    width, height = pin_screen(pin)
    if "screen" not in explicit and width and height:
        bs.screen = f"{width}x{height}"
    cores = pin_cores(pin)
    if "hardware_concurrency" not in explicit and isinstance(cores, int) and cores > 0:
        bs.hardware_concurrency = cores
    return bs


class ProfileManager:
    """Manage browser profiles: CRUD, isolation pinning, auditing, cloning, groups, and launches."""

    def __init__(self, storage_manager: StorageManager, data_dir: str = "data"):
        self.storage = storage_manager
        self.data_dir = Path(data_dir)
        self.profiles_dir = self.data_dir / "profiles"

        self.lease_holder = make_lease_holder()
        self.browser_sessions = BrowserSessionManager(storage_manager, self.lease_holder)
        self.network = NetworkAdapter(self)
        self.network_probe = NetworkProbe(self)

        self.profiles_dir.mkdir(parents=True, exist_ok=True)
        logger.info(f"Initialized ProfileManager with data directory: {self.data_dir}")

    async def initialize(self):
        """Initialize the profile manager and its database."""
        await self.storage.initialize()
        self._relocate_moved_storage_paths()
        self.browser_sessions.start_heartbeat()
        self.network.reap()
        logger.info("ProfileManager initialized")

    def _relocate_moved_storage_paths(self) -> int:
        """Re-point absolute ``storage_path`` values after the data directory moved.

        The desktop shell may adopt a data directory from an older install (for
        example after a brand/app-name change). Stored absolute paths then still
        point at the old location. Only rows whose own ``profile_<id>`` directory
        exists under the current ``profiles_dir`` are rewritten.
        """
        conn = getattr(getattr(self.storage, "db", None), "_connection", None)
        if conn is None:
            return 0
        root = self.profiles_dir.resolve()
        try:
            rows = conn.execute(
                "SELECT id, storage_path FROM profiles WHERE storage_path IS NOT NULL"
            ).fetchall()
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(f"Skipping storage path relocation: {exc}")
            return 0
        moved = 0
        for row in rows:
            profile_id, stored = row[0], row[1]
            stored_path = Path(stored)
            if not stored_path.is_absolute():
                continue
            expected = root / f"profile_{profile_id}"
            if stored_path.name != expected.name:
                continue
            try:
                if stored_path.resolve().is_relative_to(root):
                    continue
            except OSError:
                pass
            if not expected.is_dir() or expected.is_symlink():
                continue
            conn.execute(
                "UPDATE profiles SET storage_path = ? WHERE id = ?",
                (str(expected), profile_id),
            )
            moved += 1
        if moved:
            conn.commit()
            logger.info(f"Re-pointed {moved} profile storage path(s) to {root}")
        return moved

    def active_policy(self) -> tuple[IsolationPolicy, str]:
        """Return ``(policy, source)`` for the currently active fixed-optimization policy."""
        return load_active_policy(self.storage.db._connection)

    async def _existing_isolation_sets(
        self, exclude_profile_id: str | None = None
    ) -> tuple[set[str], set[str], set[str]]:
        """Collect fingerprint hashes, preset IDs, and hardware signatures across local profiles."""
        hashes: set[str] = set()
        preset_ids: set[str] = set()
        signatures: set[str] = set()
        for existing in await self.storage.list_profiles():
            if exclude_profile_id and existing.id == exclude_profile_id:
                continue
            if existing.fingerprint_hash:
                hashes.add(existing.fingerprint_hash)
            iso = parse_isolation(existing.isolation_config)
            if iso is not None:
                if iso.fingerprint_hash:
                    hashes.add(iso.fingerprint_hash)
                if iso.preset_id:
                    preset_ids.add(iso.preset_id)
                if iso.pinned_fingerprint:
                    sig = compute_hardware_signature(iso.pinned_fingerprint)
                    if sig:
                        signatures.add(sig)
            elif existing.fingerprint:
                fp_hash = compute_fingerprint_hash(existing.fingerprint)
                if fp_hash:
                    hashes.add(fp_hash)
                sig = compute_hardware_signature(existing.fingerprint)
                if sig:
                    signatures.add(sig)
        return hashes, preset_ids, signatures

    async def list_fingerprint_presets(
        self,
        os_name: str | None = None,
        *,
        kernel_family: str = "chromium",
        kernel_brand: str | None = None,
        kernel_version: int | None = None,
        os_version: str | None = None,
        architecture: str | None = None,
    ) -> list[dict[str, Any]]:
        """Return quality-filtered real device presets annotated with ``in_use``."""
        policy, _ = self.active_policy()
        hashes, preset_ids, signatures = await self._existing_isolation_sets()
        return list_filtered_presets(
            os_name,
            policy,
            used_hashes=hashes,
            used_preset_ids=preset_ids,
            used_signatures=signatures,
            kernel_family=kernel_family,
            kernel_brand=kernel_brand,
            kernel_version=kernel_version,
            os_version=os_version,
            architecture=architecture,
        )

    async def preview_isolation(
        self,
        *,
        os_choice: str | None = None,
        tier: Literal["strict", "standard"] | None = None,
        preset_id: str | None = None,
        exclude_preset_ids: set[str] | None = None,
        kernel_family: Literal["chromium", "firefox"] | None = None,
        kernel_brand: Literal["chrome", "edge", "firefox", "camoufox"] | None = None,
        kernel_version: int | None = None,
        kernel_id: str | None = None,
        os_version: str | None = None,
        architecture: Literal["x86", "arm"] | None = None,
        webrtc_policy: Literal["block", "spoof_exit", "forward", "real"] | None = None,
        canvas_policy: Literal["stable_hardware", "session_noise", "off"] | None = None,
        locale_mode: Literal["fixed", "follow_exit"] | None = None,
        languages: list[str] | None = None,
        timezone_mode: Literal["fixed", "follow_exit"] | None = None,
        timezone: str | None = None,
        install_webrtc_guard: bool | None = None,
    ) -> dict[str, Any]:
        """Preview an auto-allocated deduplicated real-device isolation config."""
        policy, source = self.active_policy()
        hashes, preset_ids, signatures = await self._existing_isolation_sets()
        iso = allocate_isolation(
            os_choice=os_choice,
            tier=tier,
            existing_hashes=hashes,
            policy=policy,
            preset_id=preset_id,
            existing_preset_ids=preset_ids,
            existing_signatures=signatures,
            exclude_preset_ids=exclude_preset_ids,
            kernel_family=kernel_family,
            kernel_brand=kernel_brand,
            kernel_version=kernel_version,
            kernel_id=kernel_id,
            os_version=os_version,
            architecture=architecture,
            webrtc_policy=webrtc_policy,
            canvas_policy=canvas_policy,
            locale_mode=locale_mode,
            languages=languages,
            timezone_mode=timezone_mode,
            timezone=timezone,
            install_webrtc_guard=install_webrtc_guard,
        )
        filtered = list_filtered_presets(
            iso.os,
            policy,
            used_hashes=hashes,
            used_preset_ids=preset_ids,
            used_signatures=signatures,
            kernel_family=iso.kernel_family,
            kernel_brand=iso.kernel_brand,
            kernel_version=iso.kernel_version,
        )
        unused_count = sum(1 for item in filtered if not item["in_use"])
        iso_public = iso.model_dump(mode="json")
        # Keep the preview payload lightweight by omitting giant font/voice lists.
        pin = iso_public.get("pinned_fingerprint")
        if isinstance(pin, dict):
            iso_public["pinned_fingerprint"] = {
                k: v for k, v in pin.items() if k not in {"fonts", "voices"}
            }
        return {
            "isolation": iso_public,
            "summary": summarize_isolation(iso, policy.policy_version),
            "policy_source": source,
            "policy_version": policy.policy_version,
            "available_unused_presets": unused_count,
            "total_presets": len(filtered),
        }

    async def create_profile(
        self,
        name: str,
        group: str | None = None,
        browser_settings: dict[str, Any] | BrowserSettings | None = None,
        proxy_config: dict[str, Any] | None = None,
        generate_fingerprint: bool = True,
        notes: str | None = None,
        fingerprint_preset: str | None = None,
        status: ProfileStatus | str | None = None,
        tags: list[str] | None = None,
        node_id: str | None = None,
        isolation: dict[str, Any] | ProfileIsolation | None = None,
        ip_drift_guard: bool = True,
    ) -> Profile:
        """Create a profile, immediately pin a deduplicated hardware fingerprint, and optionally bind a node."""
        logger.info(f"Creating new profile: {name}")

        # Validate node_id before writing anything so creation + binding is atomic.
        if node_id is not None:
            node = NetworkCatalog(self).get_node(node_id)
            if node["status"] != "active":
                raise NodeUnavailable("This node is retired or invalid and cannot be bound")

        profile = Profile(
            name=name,
            group=group,
            notes=notes,
            tags=tags or [],
            ip_drift_guard=bool(ip_drift_guard),
        )
        if status:
            profile.status = ProfileStatus(status)

        if proxy_config:
            profile.proxy = ProxyConfig(**proxy_config)
            profile.proxy.validate_authentication()

        policy, _ = self.active_policy()
        iso_input: dict[str, Any] = {}
        if isinstance(isolation, ProfileIsolation):
            iso_input = isolation.model_dump(exclude_none=True)
        elif isinstance(isolation, dict):
            iso_input = dict(isolation)

        bs_dict: dict[str, Any] = {}
        if isinstance(browser_settings, BrowserSettings):
            bs_dict = browser_settings.model_dump()
            profile.browser_settings = browser_settings.model_copy(deep=True)
        elif isinstance(browser_settings, dict):
            bs_dict = dict(browser_settings)
            merged_bs = profile.browser_settings.model_dump()
            merged_bs.update(bs_dict)
            profile.browser_settings = BrowserSettings(**merged_bs)

        explicit_bs_keys = set(bs_dict)
        chosen_os = iso_input.get("os") or bs_dict.get("os")
        chosen_preset = iso_input.get("preset_id") or fingerprint_preset
        chosen_tier = iso_input.get("tier")
        chosen_webrtc = iso_input.get("webrtc_policy")
        if chosen_webrtc is None and "webrtc_mode" in bs_dict:
            raw_w = str(bs_dict["webrtc_mode"]).lower()
            chosen_webrtc = "block" if raw_w in {"none", "block"} else "spoof_exit"
        chosen_canvas = iso_input.get("canvas_policy")
        if chosen_canvas is None and "stable_canvas" in bs_dict:
            chosen_canvas = "stable_hardware" if bs_dict["stable_canvas"] else "session_noise"
        chosen_locale_mode = iso_input.get("locale_mode")
        chosen_languages = iso_input.get("languages") or bs_dict.get("languages")

        chosen_tz_mode = iso_input.get("timezone_mode")
        chosen_tz = iso_input.get("timezone")
        if "timezone" in bs_dict and chosen_tz is None and chosen_tz_mode is None:
            if bs_dict["timezone"]:
                chosen_tz_mode = "fixed"
                chosen_tz = bs_dict["timezone"]
            else:
                chosen_tz_mode = "follow_exit"
                chosen_tz = None

        chosen_guard = iso_input.get("install_webrtc_guard")
        chosen_win: tuple[int, int] | None = None
        if iso_input.get("window_size") and len(iso_input["window_size"]) == 2:
            chosen_win = (int(iso_input["window_size"][0]), int(iso_input["window_size"][1]))
        elif "window_width" in bs_dict and "window_height" in bs_dict:
            if bs_dict["window_width"] and bs_dict["window_height"]:
                chosen_win = (int(bs_dict["window_width"]), int(bs_dict["window_height"]))

        if generate_fingerprint or isolation is not None or chosen_preset is not None:
            hashes, preset_ids, signatures = await self._existing_isolation_sets()
            allocated = allocate_isolation(
                os_choice=chosen_os,
                tier=chosen_tier,
                existing_hashes=hashes,
                policy=policy,
                preset_id=chosen_preset,
                existing_preset_ids=preset_ids,
                existing_signatures=signatures,
                kernel_family=iso_input.get("kernel_family"),
                kernel_brand=iso_input.get("kernel_brand"),
                kernel_version=iso_input.get("kernel_version"),
                kernel_id=iso_input.get("kernel_id"),
                os_version=iso_input.get("os_version"),
                architecture=iso_input.get("architecture"),
                webrtc_policy=chosen_webrtc,
                canvas_policy=chosen_canvas,
                webgl_policy=iso_input.get("webgl_policy"),
                audio_policy=iso_input.get("audio_policy"),
                client_rects_policy=iso_input.get("client_rects_policy"),
                fonts_policy=iso_input.get("fonts_policy"),
                media_devices_policy=iso_input.get("media_devices_policy"),
                speech_voices_policy=iso_input.get("speech_voices_policy"),
                locale_mode=chosen_locale_mode,
                languages=chosen_languages,
                timezone_mode=chosen_tz_mode,
                timezone=chosen_tz,
                geolocation_mode=iso_input.get("geolocation_mode"),
                geolocation=iso_input.get("geolocation"),
                do_not_track=iso_input.get("do_not_track"),
                port_scan_protection=iso_input.get("port_scan_protection"),
                port_scan_allowlist=iso_input.get("port_scan_allowlist"),
                device_name=iso_input.get("device_name"),
                mac_address=iso_input.get("mac_address"),
                startup_urls=iso_input.get("startup_urls"),
                install_webrtc_guard=chosen_guard,
                window_size=chosen_win,
                fingerprint_overrides=iso_input.get("fingerprint_overrides"),
            )
            # Apply explicit hardware_concurrency override from browser_settings if provided.
            if (
                "hardware_concurrency" in explicit_bs_keys
                and isinstance(profile.browser_settings.hardware_concurrency, int)
                and profile.browser_settings.hardware_concurrency > 0
            ):
                allocated.pinned_fingerprint["hardware_concurrency"] = (
                    profile.browser_settings.hardware_concurrency
                )
                allocated.fingerprint_hash = compute_fingerprint_hash(allocated.pinned_fingerprint)

            profile.isolation_config = allocated.model_dump(mode="json")
            profile.fingerprint = dict(allocated.pinned_fingerprint)
            profile.fingerprint_hash = allocated.fingerprint_hash
            _sync_browser_settings_from_isolation(
                profile.browser_settings, allocated, explicit_bs_keys=explicit_bs_keys
            )

        profile_dir = Path(profile.get_storage_path(str(self.profiles_dir)))
        ensure_profile_runtime_dirs(profile_dir)

        try:
            await self.storage.save_profile(profile)
            if node_id is not None:
                conn = self.storage.db._connection
                with conn:
                    conn.execute("BEGIN IMMEDIATE")
                    status_row = conn.execute(
                        "SELECT status FROM network_nodes WHERE id = ?", (node_id,)
                    ).fetchone()
                    if status_row is None or status_row[0] != "active":
                        raise NodeUnavailable("This node is retired or invalid and cannot be bound")
                    conn.execute(
                        "INSERT INTO profile_network_bindings (profile_id, node_id, row_version, bound_at) "
                        "VALUES (?, ?, 0, ?)",
                        (profile.id, node_id, network_now()),
                    )
        except BaseException:
            # Roll back profile row and directory on failure so creation + binding stays atomic.
            await self.storage.delete_profile(profile.id)
            shutil.rmtree(profile_dir, ignore_errors=True)
            raise

        await self.storage.log_usage(
            UsageStats(
                profile_id=profile.id,
                action="create_profile",
                details={"name": name, "group": group, "node_id": node_id},
            )
        )
        logger.info(f"Profile '{name}' created with ID: {profile.id} ({profile.fingerprint_hash})")
        return profile

    async def batch_create_profiles(
        self,
        *,
        name_prefix: str,
        count: int,
        start_index: int = 1,
        group: str | None = None,
        tags: list[str] | None = None,
        notes: str | None = None,
        isolation: dict[str, Any] | ProfileIsolation | None = None,
        node_ids: list[str] | None = None,
        node_assignment: Literal["none", "round_robin", "unique_only"] = "none",
        ip_drift_guard: bool = True,
    ) -> dict[str, Any]:
        """Batch-create ``count`` profiles with deduplicated hardware fingerprints."""
        if count < 1 or count > 50:
            raise ValueError("Batch count must be between 1 and 50")
        prefix = name_prefix.strip()
        if not prefix:
            raise ValueError("Name prefix cannot be empty")

        base_iso = (
            isolation.model_dump(exclude_none=True)
            if isinstance(isolation, ProfileIsolation)
            else dict(isolation or {})
        )
        # Never force every profile in a batch onto the same preset_id.
        base_iso.pop("preset_id", None)
        base_iso.pop("device_name", None)
        base_iso.pop("mac_address", None)

        pool = [nid for nid in (node_ids or []) if isinstance(nid, str) and nid.strip()]
        if node_assignment == "unique_only":
            pool = list(dict.fromkeys(pool))
            if len(pool) < count:
                raise ValueError("Choose a different proxy node for each browser.")
        if node_assignment == "round_robin" and not pool:
            raise ValueError("Choose a proxy node to continue.")
        created: list[Profile] = []
        failed: list[dict[str, Any]] = []
        width = max(2, len(str(start_index + count - 1)))

        for offset in range(count):
            seq = start_index + offset
            profile_name = f"{prefix}-{seq:0{width}d}"
            assigned_node: str | None = None
            if node_assignment == "round_robin":
                assigned_node = pool[offset % len(pool)]
            elif node_assignment == "unique_only":
                assigned_node = pool[offset]

            try:
                prof = await self.create_profile(
                    name=profile_name,
                    group=group,
                    tags=list(tags or []),
                    notes=notes,
                    node_id=assigned_node,
                    isolation=dict(base_iso),
                    ip_drift_guard=ip_drift_guard,
                )
                created.append(prof)
            except Exception as exc:  # noqa: BLE001
                failed.append({"index": seq, "name": profile_name, "error": str(exc)})

        return {
            "created": created,
            "failed": failed,
            "total_requested": count,
            "created_count": len(created),
        }

    async def get_profile(self, profile_id: str) -> Profile | None:
        """Get a profile by ID."""
        profile = await self.storage.get_profile(profile_id)
        if profile:
            if profile.storage_path and not Path(profile.storage_path).is_absolute():
                try:
                    profile.storage_path = str(profile_data_path(self, profile))
                except ValueError:
                    pass
            logger.debug(f"Loaded profile: {profile.name} ({profile_id})")
        else:
            logger.warning(f"Profile with ID {profile_id} not found")
        return profile

    async def update_profile(
        self,
        profile_id: str,
        updates: dict[str, Any],
        expected_row_version: int | None = None,
    ) -> Profile | None:
        """Update a profile, guarded by optimistic concurrency and a local profile lock."""
        logger.info(f"Updating profile {profile_id}")

        async with profile_lock(self, profile_id):
            profile = await self.get_profile(profile_id)
            if not profile:
                return None
            guard = profile.row_version if expected_row_version is None else expected_row_version
            if guard != profile.row_version:
                raise StaleWriteError(profile_id, expected_row_version)

            proxy_before = profile.proxy
            policy, _ = self.active_policy()

            for key, value in updates.items():
                if key == "proxy_config":
                    key = "proxy"

                if key == "isolation" and isinstance(value, dict):
                    current_iso = parse_isolation(profile.isolation_config) or (
                        isolation_from_legacy_row(
                            profile.browser_settings.model_dump(), profile.fingerprint, policy
                        )
                    )
                    merged_iso = current_iso.model_dump()
                    for field_key in (
                        "tier",
                        "kernel_family",
                        "kernel_brand",
                        "kernel_version",
                        "kernel_id",
                        "os",
                        "os_version",
                        "architecture",
                        "webrtc_policy",
                        "canvas_policy",
                        "webgl_policy",
                        "audio_policy",
                        "client_rects_policy",
                        "fonts_policy",
                        "media_devices_policy",
                        "speech_voices_policy",
                        "locale_mode",
                        "languages",
                        "timezone_mode",
                        "timezone",
                        "geolocation_mode",
                        "geolocation",
                        "do_not_track",
                        "port_scan_protection",
                        "port_scan_allowlist",
                        "device_name",
                        "mac_address",
                        "startup_urls",
                        "install_webrtc_guard",
                        "window_size",
                    ):
                        if field_key in value:
                            merged_iso[field_key] = value[field_key]

                    fam, brand = normalize_kernel_choice(
                        merged_iso.get("kernel_family"), merged_iso.get("kernel_brand")
                    )
                    merged_iso["kernel_family"] = fam
                    merged_iso["kernel_brand"] = brand

                    requested_preset = value.get("preset_id")
                    os_changed = "os" in value and value["os"] != current_iso.os
                    arch_changed = (
                        "architecture" in value
                        and value["architecture"] is not None
                        and value["architecture"] != current_iso.architecture
                    )
                    reallocate = (
                        bool(value.get("reallocate_hardware"))
                        or os_changed
                        or (
                            requested_preset is not None
                            and requested_preset != current_iso.preset_id
                        )
                        or arch_changed
                    )
                    fp_overrides = (
                        dict(value["fingerprint_overrides"])
                        if isinstance(value.get("fingerprint_overrides"), dict)
                        else {}
                    )

                    if reallocate:
                        hashes, preset_ids, signatures = await self._existing_isolation_sets(
                            exclude_profile_id=profile_id
                        )
                        win_val = merged_iso.get("window_size")
                        win_tuple = (
                            (int(win_val[0]), int(win_val[1]))
                            if isinstance(win_val, (list, tuple)) and len(win_val) == 2
                            else None
                        )
                        updated_iso = allocate_isolation(
                            os_choice=merged_iso.get("os"),
                            tier=merged_iso.get("tier"),
                            existing_hashes=hashes,
                            policy=policy,
                            preset_id=requested_preset,
                            existing_preset_ids=preset_ids,
                            existing_signatures=signatures,
                            kernel_family=fam,
                            kernel_brand=brand,
                            kernel_version=merged_iso.get("kernel_version"),
                            kernel_id=merged_iso.get("kernel_id"),
                            os_version=merged_iso.get("os_version"),
                            architecture=merged_iso.get("architecture"),
                            webrtc_policy=merged_iso.get("webrtc_policy"),
                            canvas_policy=merged_iso.get("canvas_policy"),
                            webgl_policy=merged_iso.get("webgl_policy"),
                            audio_policy=merged_iso.get("audio_policy"),
                            client_rects_policy=merged_iso.get("client_rects_policy"),
                            fonts_policy=merged_iso.get("fonts_policy"),
                            media_devices_policy=merged_iso.get("media_devices_policy"),
                            speech_voices_policy=merged_iso.get("speech_voices_policy"),
                            locale_mode=merged_iso.get("locale_mode"),
                            languages=merged_iso.get("languages"),
                            timezone_mode=merged_iso.get("timezone_mode"),
                            timezone=merged_iso.get("timezone"),
                            geolocation_mode=merged_iso.get("geolocation_mode"),
                            geolocation=merged_iso.get("geolocation"),
                            do_not_track=merged_iso.get("do_not_track"),
                            port_scan_protection=merged_iso.get("port_scan_protection"),
                            port_scan_allowlist=merged_iso.get("port_scan_allowlist"),
                            device_name=merged_iso.get("device_name"),
                            mac_address=merged_iso.get("mac_address"),
                            startup_urls=merged_iso.get("startup_urls"),
                            install_webrtc_guard=merged_iso.get("install_webrtc_guard"),
                            window_size=win_tuple,
                            fingerprint_overrides=fp_overrides or None,
                        )
                    else:
                        updated_iso = ProfileIsolation.model_validate(merged_iso)
                        pin = dict(updated_iso.pinned_fingerprint or profile.fingerprint or {})
                        kernel_changed = (
                            fam != current_iso.kernel_family
                            or brand != current_iso.kernel_brand
                            or updated_iso.kernel_version != current_iso.kernel_version
                        )
                        if pin:
                            if kernel_changed and "user_agent" not in fp_overrides:
                                target_v = updated_iso.kernel_version or (
                                    DEFAULT_FIREFOX_MAJOR
                                    if fam == "firefox"
                                    else (policy.recommended_chrome_major or DEFAULT_CHROME_MAJOR)
                                )
                                pin["user_agent"] = build_kernel_user_agent(
                                    updated_iso.os,
                                    kernel_family=fam,
                                    kernel_brand=brand,
                                    kernel_version=target_v,
                                )
                                pin["chrome_major"] = target_v
                                pin["kernel_family"] = fam
                                pin["kernel_brand"] = brand
                                pin["kernel_version"] = target_v
                            if updated_iso.os_version:
                                pin["platform_version"] = updated_iso.os_version
                            if updated_iso.architecture:
                                pin["architecture"] = updated_iso.architecture
                            if updated_iso.device_name:
                                pin["device_name"] = updated_iso.device_name
                            if updated_iso.mac_address:
                                pin["mac_address"] = updated_iso.mac_address
                            for ov_k in (
                                "user_agent",
                                "screen_width",
                                "screen_height",
                                "device_pixel_ratio",
                                "hardware_concurrency",
                                "device_memory",
                                "webgl_vendor",
                                "webgl_renderer",
                                "fonts",
                                "media_devices",
                                "device_name",
                                "mac_address",
                            ):
                                if ov_k in fp_overrides and fp_overrides[ov_k] is not None:
                                    pin[ov_k] = fp_overrides[ov_k]
                            if "screen_width" in fp_overrides or "screen_height" in fp_overrides:
                                sw = int(pin.get("screen_width") or 1920)
                                sh = int(pin.get("screen_height") or 1080)
                                taskbar = 38 if updated_iso.os == "macos" else 48
                                pin["avail_width"] = sw
                                pin["avail_height"] = max(480, sh - taskbar)
                            pin = normalize_pinned_fingerprint(
                                pin,
                                os_hint=updated_iso.os,
                                chrome_major=updated_iso.kernel_version
                                or (policy.recommended_chrome_major or DEFAULT_CHROME_MAJOR),
                                kernel_family=fam,
                                kernel_brand=brand,
                                kernel_version=updated_iso.kernel_version,
                            )
                            updated_iso.pinned_fingerprint = pin
                            updated_iso.fingerprint_hash = compute_fingerprint_hash(pin)

                    profile.isolation_config = updated_iso.model_dump(mode="json")
                    if updated_iso.pinned_fingerprint:
                        profile.fingerprint = dict(updated_iso.pinned_fingerprint)
                    profile.fingerprint_hash = (
                        updated_iso.fingerprint_hash or profile.fingerprint_hash
                    )
                    _sync_browser_settings_from_isolation(profile.browser_settings, updated_iso)
                    continue

                if hasattr(profile, key):
                    if key == "tags":
                        value = normalize_tags(value if value is not None else [])
                    elif key == "status" and isinstance(value, str):
                        value = ProfileStatus(value)
                    elif key == "proxy" and value is not None:
                        if isinstance(value, dict):
                            value = ProxyConfig(**value)
                        value.validate_authentication()
                    elif key == "proxy" and value is None:
                        value = None
                    elif key == "ip_drift_guard":
                        value = bool(value)
                    elif key == "browser_settings" and value is not None:
                        if isinstance(value, dict):
                            if "webrtc_mode" in value and isinstance(value["webrtc_mode"], str):
                                try:
                                    value["webrtc_mode"] = WebRTCMode(value["webrtc_mode"])
                                except ValueError:
                                    value["webrtc_mode"] = WebRTCMode.REPLACE
                            value = BrowserSettings(**value)
                    setattr(profile, key, value)

            # Keep isolation_config synchronized if browser_settings changed directly.
            if "browser_settings" in updates and "isolation" not in updates:
                synced_iso = parse_isolation(profile.isolation_config)
                if synced_iso is not None:
                    bs = profile.browser_settings
                    if bs.os in {"macos", "windows", "linux"}:
                        synced_iso.os = bs.os  # type: ignore[assignment]
                    if bs.languages:
                        synced_iso.languages = list(bs.languages)
                    if bs.timezone:
                        synced_iso.timezone_mode = "fixed"
                        synced_iso.timezone = bs.timezone
                    elif "timezone" in (updates.get("browser_settings") or {}):
                        synced_iso.timezone_mode = "follow_exit"
                        synced_iso.timezone = None
                    synced_iso.webrtc_policy = (
                        "block" if bs.webrtc_mode == WebRTCMode.NONE else "spoof_exit"
                    )
                    synced_iso.canvas_policy = (
                        "stable_hardware" if bs.stable_canvas else "session_noise"
                    )
                    if bs.window_width and bs.window_height:
                        synced_iso.window_size = (bs.window_width, bs.window_height)
                    profile.isolation_config = synced_iso.model_dump(mode="json")

            if "proxy_config" in updates or "proxy" in updates:
                if profile.proxy != proxy_before:
                    profile.proxy_check = None

            if "browser_settings" in updates and profile.fingerprint:
                p_os = pinned_os(profile.fingerprint)
                if p_os and p_os != profile.browser_settings.os:
                    logger.warning(
                        f"Profile {profile_id} is now set to {profile.browser_settings.os} "
                        f"while its pinned machine is {p_os}"
                    )

            profile.updated_at = datetime.now()
            await self.storage.update_profile(profile, expected_row_version=guard)

            await self.storage.log_usage(
                UsageStats(
                    profile_id=profile_id,
                    action="update_profile",
                    details={"updated_fields": list(updates.keys())},
                )
            )
            logger.info(f"Profile {profile_id} updated")
            return profile

    async def delete_profile(self, profile_id: str, remove_data: bool = True) -> bool:
        """Permanently delete a closed profile and its on-disk data (no Trash)."""
        if not await self.get_profile(profile_id):
            return False
        async with profile_operation(self, profile_id) as profile:
            if remove_data:
                try:
                    path = profile_data_path(self, profile)
                    if path.exists():
                        await run_file_operation(shutil.rmtree, path)
                except ValueError:
                    pass
            return await self.storage.delete_profile(profile_id)

    async def list_profiles(
        self,
        group: str | None = None,
        status: ProfileStatus | None = None,
        filters: dict[str, Any] | None = None,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[Profile]:
        """List profiles with optional filtering."""
        combined_filters: dict[str, Any] = {}
        if group:
            combined_filters["group"] = group
        if status:
            combined_filters["status"] = status
        if filters:
            combined_filters.update(filters)
        profiles = await self.storage.list_profiles(combined_filters, limit, offset)
        logger.debug(f"Loaded {len(profiles)} profiles")
        return profiles

    async def bulk_update_tags(
        self, profiles: list[dict], add: list[str], remove: list[str]
    ) -> dict:
        add, remove = normalize_tags(add), normalize_tags(remove)
        result: dict[str, list] = {"updated": [], "skipped": []}
        seen: set[str] = set()
        for target in profiles:
            profile_id = target["id"]
            if profile_id in seen:
                continue
            seen.add(profile_id)
            async with profile_lock(self, profile_id):
                profile = await self.get_profile(profile_id)
                if profile is None:
                    result["skipped"].append({"id": profile_id, "reason": "Profile not found"})
                    continue
                try:
                    tags = normalize_tags([tag for tag in profile.tags if tag not in remove] + add)
                    updated = await self.storage.db.set_profile_tags(
                        profile_id, tags, target["row_version"]
                    )
                    result["updated"].append(updated)
                except StaleWriteError:
                    result["skipped"].append(
                        {"id": profile_id, "reason": "Profile changed; reload before editing tags"}
                    )
                except ValueError as exc:
                    result["skipped"].append({"id": profile_id, "reason": str(exc)})
        return result

    async def clone_profile(
        self, source_id: str, new_name: str, regenerate_fingerprint: bool = True
    ) -> Profile | None:
        if not await self.get_profile(source_id):
            return None
        async with profile_operation(self, source_id):
            return await self._clone_profile_unlocked(source_id, new_name, regenerate_fingerprint)

    async def _clone_profile_unlocked(
        self, source_id: str, new_name: str, regenerate_fingerprint: bool = True
    ) -> Profile | None:
        logger.info(f"Cloning profile {source_id} -> {new_name}")
        source_profile = await self.get_profile(source_id)
        if not source_profile:
            return None

        profile_data = source_profile.model_dump()
        profile_data.pop("id")
        profile_data["name"] = new_name
        profile_data["created_at"] = datetime.now()
        profile_data["updated_at"] = datetime.now()
        profile_data["last_used"] = None
        profile_data["storage_path"] = None
        profile_data["proxy_check"] = None
        profile_data["last_exit_ip"] = None
        profile_data["last_exit_country"] = None
        profile_data["last_exit_at"] = None
        profile_data["cloud_revision"] = 0
        profile_data["cloud_synced_at"] = None
        profile_data["row_version"] = 0

        new_profile = Profile(**profile_data)

        if regenerate_fingerprint:
            policy, _ = self.active_policy()
            hashes, preset_ids, signatures = await self._existing_isolation_sets()
            source_iso = parse_isolation(source_profile.isolation_config)
            allocated = allocate_isolation(
                os_choice=source_iso.os if source_iso else source_profile.browser_settings.os,
                tier=source_iso.tier if source_iso else policy.default_tier,
                existing_hashes=hashes,
                policy=policy,
                existing_preset_ids=preset_ids,
                existing_signatures=signatures,
                kernel_family=source_iso.kernel_family if source_iso else None,
                kernel_brand=source_iso.kernel_brand if source_iso else None,
                kernel_version=source_iso.kernel_version if source_iso else None,
                kernel_id=source_iso.kernel_id if source_iso else None,
                os_version=source_iso.os_version if source_iso else None,
                architecture=source_iso.architecture if source_iso else None,
                webrtc_policy=source_iso.webrtc_policy if source_iso else None,
                canvas_policy=source_iso.canvas_policy if source_iso else None,
                webgl_policy=source_iso.webgl_policy if source_iso else None,
                audio_policy=source_iso.audio_policy if source_iso else None,
                client_rects_policy=source_iso.client_rects_policy if source_iso else None,
                fonts_policy=source_iso.fonts_policy if source_iso else None,
                media_devices_policy=source_iso.media_devices_policy if source_iso else None,
                speech_voices_policy=source_iso.speech_voices_policy if source_iso else None,
                locale_mode=source_iso.locale_mode if source_iso else None,
                languages=source_iso.languages if source_iso else None,
                timezone_mode=source_iso.timezone_mode if source_iso else None,
                timezone=source_iso.timezone if source_iso else None,
                geolocation_mode=source_iso.geolocation_mode if source_iso else None,
                geolocation=source_iso.geolocation if source_iso else None,
                do_not_track=source_iso.do_not_track if source_iso else None,
                port_scan_protection=source_iso.port_scan_protection if source_iso else None,
                port_scan_allowlist=source_iso.port_scan_allowlist if source_iso else None,
                startup_urls=source_iso.startup_urls if source_iso else None,
                install_webrtc_guard=source_iso.install_webrtc_guard if source_iso else None,
                window_size=source_iso.window_size if source_iso else None,
            )
            new_profile.isolation_config = allocated.model_dump(mode="json")
            new_profile.fingerprint = dict(allocated.pinned_fingerprint)
            new_profile.fingerprint_hash = allocated.fingerprint_hash
            _sync_browser_settings_from_isolation(new_profile.browser_settings, allocated)

        profile_dir = Path(new_profile.get_storage_path(str(self.profiles_dir)))
        ensure_profile_runtime_dirs(profile_dir)

        source_path = profile_data_path(self, source_profile)
        if source_path.exists():
            try:
                await run_file_operation(copy_profile_data, source_path, profile_dir)
            except BaseException:
                shutil.rmtree(profile_dir, ignore_errors=True)
                raise

        await self.storage.save_profile(new_profile)
        await self.storage.log_usage(
            UsageStats(
                profile_id=new_profile.id,
                action="clone_profile",
                details={"source_id": source_id, "new_name": new_name},
            )
        )
        logger.info(f"Profile cloned: {new_profile.id}")
        return new_profile

    async def rotate_profile_fingerprint(
        self,
        profile_id: str,
        *,
        os_choice: str | None = None,
        preset_id: str | None = None,
        kernel_family: Literal["chromium", "firefox"] | None = None,
        kernel_brand: Literal["chrome", "edge", "firefox", "camoufox"] | None = None,
        kernel_version: int | None = None,
    ) -> Profile | None:
        """Allocate and immediately pin a fresh deduplicated hardware fingerprint."""
        logger.info(f"Rotating fingerprint for profile {profile_id}")

        async with profile_lock(self, profile_id):
            profile = await self.get_profile(profile_id)
            if not profile:
                return None

            policy, _ = self.active_policy()
            current_iso = parse_isolation(profile.isolation_config)
            hashes, preset_ids, signatures = await self._existing_isolation_sets()
            if profile.fingerprint_hash:
                hashes.add(profile.fingerprint_hash)
            exclude_ids = (
                {current_iso.preset_id} if (current_iso and current_iso.preset_id) else set()
            )

            allocated = allocate_isolation(
                os_choice=os_choice
                or (current_iso.os if current_iso else profile.browser_settings.os),
                tier=current_iso.tier if current_iso else policy.default_tier,
                existing_hashes=hashes,
                policy=policy,
                preset_id=preset_id,
                existing_preset_ids=preset_ids,
                existing_signatures=signatures,
                exclude_preset_ids=exclude_ids,
                kernel_family=kernel_family or (current_iso.kernel_family if current_iso else None),
                kernel_brand=kernel_brand or (current_iso.kernel_brand if current_iso else None),
                kernel_version=(
                    kernel_version
                    if kernel_version is not None
                    else (current_iso.kernel_version if current_iso else None)
                ),
                kernel_id=current_iso.kernel_id if current_iso else None,
                os_version=current_iso.os_version if (current_iso and not os_choice) else None,
                architecture=current_iso.architecture if (current_iso and not os_choice) else None,
                webrtc_policy=current_iso.webrtc_policy if current_iso else None,
                canvas_policy=current_iso.canvas_policy if current_iso else None,
                webgl_policy=current_iso.webgl_policy if current_iso else None,
                audio_policy=current_iso.audio_policy if current_iso else None,
                client_rects_policy=current_iso.client_rects_policy if current_iso else None,
                fonts_policy=current_iso.fonts_policy if current_iso else None,
                media_devices_policy=current_iso.media_devices_policy if current_iso else None,
                speech_voices_policy=current_iso.speech_voices_policy if current_iso else None,
                locale_mode=current_iso.locale_mode if current_iso else None,
                languages=current_iso.languages if current_iso else None,
                timezone_mode=current_iso.timezone_mode if current_iso else None,
                timezone=current_iso.timezone if current_iso else None,
                geolocation_mode=current_iso.geolocation_mode if current_iso else None,
                geolocation=current_iso.geolocation if current_iso else None,
                do_not_track=current_iso.do_not_track if current_iso else None,
                port_scan_protection=current_iso.port_scan_protection if current_iso else None,
                port_scan_allowlist=current_iso.port_scan_allowlist if current_iso else None,
                startup_urls=current_iso.startup_urls if current_iso else None,
                install_webrtc_guard=current_iso.install_webrtc_guard if current_iso else None,
                window_size=current_iso.window_size if current_iso else None,
            )
            profile.isolation_config = allocated.model_dump(mode="json")
            profile.fingerprint = dict(allocated.pinned_fingerprint)
            profile.fingerprint_hash = allocated.fingerprint_hash
            _sync_browser_settings_from_isolation(profile.browser_settings, allocated)
            profile.updated_at = datetime.now()

            await self.storage.update_profile(profile, expected_row_version=profile.row_version)
            await self.storage.log_usage(
                UsageStats(
                    profile_id=profile_id,
                    action="rotate_fingerprint",
                    details={"fingerprint_hash": allocated.fingerprint_hash},
                )
            )
            logger.info(
                f"Fingerprint for profile {profile_id} rotated to {allocated.fingerprint_hash}"
            )
            return profile

    async def reoptimize_profile(self, profile_id: str) -> Profile | None:
        """Apply the latest active isolation policy & hardening without replacing hardware identity."""
        async with profile_lock(self, profile_id):
            profile = await self.get_profile(profile_id)
            if not profile:
                return None

            policy, source = self.active_policy()
            current_iso = parse_isolation(profile.isolation_config)
            if current_iso is None:
                current_iso = isolation_from_legacy_row(
                    profile.browser_settings.model_dump(), profile.fingerprint, policy
                )

            # If no hardware pin exists yet (legacy profile), pin one now; otherwise preserve it!
            if not current_iso.pinned_fingerprint:
                hashes, preset_ids, signatures = await self._existing_isolation_sets(
                    exclude_profile_id=profile_id
                )
                allocated = allocate_isolation(
                    os_choice=current_iso.os,
                    tier=current_iso.tier,
                    existing_hashes=hashes,
                    policy=policy,
                    existing_preset_ids=preset_ids,
                    existing_signatures=signatures,
                    webrtc_policy=current_iso.webrtc_policy,
                    canvas_policy=current_iso.canvas_policy,
                    locale_mode=current_iso.locale_mode,
                    languages=current_iso.languages,
                    timezone_mode=current_iso.timezone_mode,
                    timezone=current_iso.timezone,
                    install_webrtc_guard=policy.install_webrtc_guard,
                    window_size=current_iso.window_size,
                )
                current_iso = allocated
            else:
                pin = normalize_pinned_fingerprint(
                    dict(current_iso.pinned_fingerprint),
                    os_hint=current_iso.os,
                    chrome_major=policy.recommended_chrome_major or DEFAULT_CHROME_MAJOR,
                )
                current_iso.pinned_fingerprint = pin
                current_iso.fingerprint_hash = compute_fingerprint_hash(pin)
                current_iso.policy_version = policy.policy_version
                current_iso.install_webrtc_guard = policy.install_webrtc_guard

            profile.isolation_config = current_iso.model_dump(mode="json")
            profile.fingerprint = dict(current_iso.pinned_fingerprint)
            profile.fingerprint_hash = current_iso.fingerprint_hash
            _sync_browser_settings_from_isolation(profile.browser_settings, current_iso)
            profile.updated_at = datetime.now()

            # Tighten private 0700 storage directory permissions.
            try:
                pdir = profile_data_path(self, profile)
                ensure_profile_runtime_dirs(pdir)
            except (ValueError, OSError) as exc:
                logger.warning(f"Could not refresh storage hardening for {profile_id}: {exc}")

            await self.storage.update_profile(profile, expected_row_version=profile.row_version)
            await self.storage.log_usage(
                UsageStats(
                    profile_id=profile_id,
                    action="reoptimize_isolation",
                    details={"policy_version": policy.policy_version, "source": source},
                )
            )
            return profile

    async def audit_profile(self, profile_id: str) -> dict[str, Any]:
        """Run the comprehensive Isolation Audit on a profile."""
        return await run_isolation_audit(self, profile_id)

    async def get_profile_stats(self, profile_id: str) -> dict[str, Any]:
        """Get usage statistics for a profile."""
        profile = await self.get_profile(profile_id)
        if not profile:
            return {}
        stats = await self.storage.get_profile_usage_stats(profile_id)
        return {
            "profile_id": profile_id,
            "name": profile.name,
            "status": profile.status,
            "created_at": profile.created_at,
            "last_used": profile.last_used,
            "total_sessions": len([s for s in stats if s.action == "launch_browser"]),
            "total_duration_minutes": sum(s.duration or 0 for s in stats) // 60,
            "last_session": profile.last_used,
            "success_rate": len([s for s in stats if s.success]) / len(stats) if stats else 0,
            "actions": [
                {
                    "action": s.action,
                    "timestamp": s.timestamp.isoformat(),
                    "success": s.success,
                }
                for s in stats
            ],
        }

    async def bulk_update_profiles(self, profile_ids: list[str], updates: dict[str, Any]) -> int:
        logger.info(f"Bulk-updating {len(profile_ids)} profiles")
        updated_count = 0
        for profile_id in profile_ids:
            try:
                result = await self.update_profile(profile_id, updates)
                if result:
                    updated_count += 1
            except Exception as exc:
                logger.error(f"Failed to update profile {profile_id}: {exc}")
        return updated_count

    # --- Profile group operations ---

    async def create_group(self, name: str, description: str | None = None) -> dict[str, Any]:
        group = ProfileGroup(name=name, description=description)
        await self.storage.save_profile_group(group)
        return {
            "id": group.id,
            "name": group.name,
            "description": group.description,
            "created_at": group.created_at,
        }

    async def get_group(self, group_id: str) -> dict[str, Any] | None:
        groups = await self.storage.list_profile_groups()
        group = next((g for g in groups if g.id == group_id), None)
        if not group:
            return None
        profiles = await self.list_profiles(filters={"group": group_id})
        return {
            "id": group.id,
            "name": group.name,
            "description": group.description,
            "profile_count": len(profiles),
            "created_at": group.created_at,
        }

    async def list_groups(self) -> list[dict[str, Any]]:
        groups = await self.storage.list_profile_groups()
        result = []
        for group in groups:
            profiles = await self.list_profiles(filters={"group": group.id})
            result.append(
                {
                    "id": group.id,
                    "name": group.name,
                    "description": group.description,
                    "profile_count": len(profiles),
                    "created_at": group.created_at,
                }
            )
        return result

    async def update_group(self, group_id: str, updates: dict[str, Any]) -> dict[str, Any] | None:
        groups = await self.storage.list_profile_groups()
        group = next((g for g in groups if g.id == group_id), None)
        if not group:
            return None
        for key, value in updates.items():
            if hasattr(group, key):
                setattr(group, key, value)
        await self.storage.save_profile_group(group)
        profiles = await self.list_profiles(filters={"group": group_id})
        return {
            "id": group.id,
            "name": group.name,
            "description": group.description,
            "profile_count": len(profiles),
            "created_at": group.created_at,
        }

    async def delete_group(self, group_id: str) -> bool:
        groups = await self.storage.list_profile_groups()
        group = next((g for g in groups if g.id == group_id), None)
        if not group:
            return False
        profiles = await self.list_profiles(filters={"group": group_id})
        for profile in profiles:
            await self.update_profile(profile.id, {"group": None})
        return await self.storage.delete_profile_group(group_id)

    async def refresh_browser_version(self, profile_id: str) -> Profile | None:
        """Advance only the Chrome version/User-Agent of a pinned profile, keeping all hardware."""
        async with profile_lock(self, profile_id):
            profile = await self.get_profile(profile_id)
            if not profile:
                return None
            if not profile.fingerprint:
                raise ValueError("This profile has no pinned machine yet; launch it once first.")

            policy, _ = self.active_policy()
            iso = parse_isolation(profile.isolation_config)
            fam = iso.kernel_family if iso else "chromium"
            brand = iso.kernel_brand if iso else "chrome"
            target_major = (
                (policy.recommended_camoufox_major or DEFAULT_FIREFOX_MAJOR)
                if fam == "firefox"
                else (policy.recommended_chrome_major or DEFAULT_CHROME_MAJOR)
            )
            before = browser_major(profile.fingerprint)
            p_os = pinned_os(profile.fingerprint) or profile.browser_settings.os
            profile.fingerprint = refresh_chrome_version(
                profile.fingerprint,
                target_major=target_major,
                os_hint=p_os,
                kernel_family=fam,
                kernel_brand=brand,
            )
            after = browser_major(profile.fingerprint)
            new_hash = compute_fingerprint_hash(profile.fingerprint)
            profile.fingerprint_hash = new_hash

            if iso is not None:
                iso.kernel_version = target_major
                iso.pinned_fingerprint = dict(profile.fingerprint)
                iso.fingerprint_hash = new_hash
                profile.isolation_config = iso.model_dump(mode="json")

            profile.updated_at = datetime.now()
            await self.storage.update_profile(profile, expected_row_version=profile.row_version)
            await self.storage.log_usage(
                UsageStats(
                    profile_id=profile_id,
                    action="refresh_browser_version",
                    details={"from": before, "to": after},
                )
            )
            return profile

    async def reconcile_os(self, profile_id: str, keep_machine: bool) -> Profile | None:
        """Put a profile's OS setting and pinned machine back in agreement."""
        async with profile_lock(self, profile_id):
            profile = await self.get_profile(profile_id)
            if not profile:
                return None
            if not profile.fingerprint:
                raise ValueError("This profile has no pinned machine yet, so nothing can disagree.")

            p_os = pinned_os(profile.fingerprint)
            if not p_os:
                raise ValueError(
                    "Cannot tell which operating system this profile's machine describes."
                )
            if p_os == profile.browser_settings.os:
                raise ValueError(f"This profile is already set to {p_os}.")

            was = profile.browser_settings.os
            policy, _ = self.active_policy()
            iso = parse_isolation(profile.isolation_config) or isolation_from_legacy_row(
                profile.browser_settings.model_dump(), profile.fingerprint, policy
            )

            if keep_machine:
                profile.browser_settings.os = p_os
                iso.os = p_os
                profile.isolation_config = iso.model_dump(mode="json")
            else:
                hashes, preset_ids, signatures = await self._existing_isolation_sets(
                    exclude_profile_id=profile_id
                )
                allocated = allocate_isolation(
                    os_choice=profile.browser_settings.os,
                    tier=iso.tier,
                    existing_hashes=hashes,
                    policy=policy,
                    existing_preset_ids=preset_ids,
                    existing_signatures=signatures,
                )
                iso = allocated
                profile.fingerprint = dict(allocated.pinned_fingerprint)
                profile.fingerprint_hash = allocated.fingerprint_hash
                profile.isolation_config = allocated.model_dump(mode="json")
                width, height = pin_screen(profile.fingerprint)
                if width and height:
                    profile.browser_settings.screen = f"{width}x{height}"

            profile.updated_at = datetime.now()
            await self.storage.update_profile(profile, expected_row_version=profile.row_version)
            await self.storage.log_usage(
                UsageStats(
                    profile_id=profile_id,
                    action="reconcile_os",
                    details={
                        "kept": "machine" if keep_machine else "setting",
                        "from": was,
                        "to": profile.browser_settings.os,
                    },
                )
            )
            return profile

    async def clear_geography(self, profile_ids: list[str]) -> dict[str, list[str]]:
        """Drop stored timezone and coordinates so the proxy supplies both."""
        cleared: list[str] = []
        unchanged: list[str] = []
        not_found: list[str] = []

        for profile_id in profile_ids:
            async with profile_lock(self, profile_id):
                profile = await self.get_profile(profile_id)
                if not profile:
                    not_found.append(profile_id)
                    continue
                if not profile.browser_settings.clear_geography():
                    unchanged.append(profile_id)
                    continue
                iso = parse_isolation(profile.isolation_config)
                if iso is not None:
                    iso.timezone_mode = "follow_exit"
                    iso.timezone = None
                    profile.isolation_config = iso.model_dump(mode="json")
                profile.updated_at = datetime.now()
                await self.storage.update_profile(profile, expected_row_version=profile.row_version)
                await self.storage.log_usage(
                    UsageStats(profile_id=profile_id, action="clear_geography", details={})
                )
                cleared.append(profile_id)

        return {"cleared": cleared, "unchanged": unchanged, "not_found": not_found}

    # --- Portability ---

    async def export_profile(self, profile_id: str, destination: Path) -> Path:
        async with profile_operation(self, profile_id) as profile:
            await run_file_operation(
                profile_archive.export_profile,
                profile,
                profile_data_path(self, profile),
                destination,
            )
        await self.storage.log_usage(
            UsageStats(profile_id=profile_id, action="export_profile", details={})
        )
        return destination

    async def import_profile(self, source: Path, name: str | None = None) -> Profile:
        record = profile_archive.read_archive(source)
        profile = Profile(**{**record, "name": name or record.get("name") or "Imported profile"})
        profile.id = generate_profile_id()
        profile.storage_path = None
        profile.deleted_at = None
        profile.row_version = 0
        profile.group = None
        profile.proxy_check = None
        profile.last_exit_ip = None
        profile.last_exit_country = None
        profile.last_exit_at = None
        profile.cloud_revision = 0
        profile.cloud_synced_at = None

        if profile.isolation_config is None and profile.fingerprint:
            policy, _ = self.active_policy()
            iso = isolation_from_legacy_row(
                profile.browser_settings.model_dump(), profile.fingerprint, policy
            )
            profile.isolation_config = iso.model_dump(mode="json")
            profile.fingerprint_hash = iso.fingerprint_hash

        data_dir = Path(profile.get_storage_path(str(self.profiles_dir)))
        data_dir.mkdir(parents=True, exist_ok=False)
        try:
            await run_file_operation(profile_archive.extract_data, source, data_dir)
            await self.storage.save_profile(profile)
        except BaseException:
            shutil.rmtree(data_dir, ignore_errors=True)
            raise

        await self.storage.log_usage(
            UsageStats(
                profile_id=profile.id, action="import_profile", details={"name": profile.name}
            )
        )
        return profile

    # --- Embedded Electron session control ---

    async def prepare_session(
        self,
        profile_id: str,
        *,
        allow_ip_drift: bool = False,
        include_proxy_secrets: bool = True,
    ) -> dict[str, Any]:
        """Prepare a profile's isolated proxy runtime, verify exit IP, enforce drift guard, and return CDP descriptor."""
        async with profile_lock(self, profile_id):
            return await self._prepare_session(
                profile_id,
                allow_ip_drift=allow_ip_drift,
                include_proxy_secrets=include_proxy_secrets,
            )

    async def _prepare_session(
        self,
        profile_id: str,
        *,
        allow_ip_drift: bool = False,
        include_proxy_secrets: bool = True,
    ) -> dict[str, Any]:
        acquired = await self.storage.acquire_lease(
            profile_id, self.lease_holder, get_settings().lease_ttl
        )
        if not acquired:
            lease = await self.storage.get_lease(profile_id)
            if lease is None or not await self.get_profile(profile_id):
                raise ValueError(f"Profile with ID {profile_id} not found")
            raise ProfileLocked(profile_id, lease[0])

        network = None
        external_proc = None
        current_ip: str | None = None
        current_country: str | None = None
        current_city: str | None = None
        try:
            profile = await self.get_profile(profile_id)
            if not profile:
                raise ValueError(f"Profile with ID {profile_id} not found")

            policy, _ = self.active_policy()

            # Idempotent return if this sidecar already holds the running session.
            if self.browser_sessions.is_running(profile_id):
                existing_session = self.browser_sessions.active_sessions[profile_id]
                active_net = existing_session.network or self.network.runtimes.get(profile_id)
                iso = parse_isolation(profile.isolation_config) or isolation_from_legacy_row(
                    profile.browser_settings.model_dump(), profile.fingerprint, policy
                )
                existing_payload = getattr(existing_session, "session_payload", None) or {}
                existing_kernel = existing_payload.get("kernel")
                existing_mode = existing_payload.get("launch_mode", "embedded")
                return compile_session_payload(
                    profile,
                    iso,
                    policy,
                    network=active_net,
                    exit_ip=active_net.exit_ip if active_net else None,
                    exit_country=getattr(active_net, "exit_country", None),
                    exit_city=getattr(active_net, "exit_city", None) if active_net else None,
                    include_proxy_secrets=include_proxy_secrets,
                    kernel_descriptor=existing_kernel
                    if isinstance(existing_kernel, dict)
                    else None,
                    launch_mode="external" if existing_mode == "external" else "embedded",
                    process_id=getattr(existing_session, "process_id", None),
                )

            network = await self.network.prepare(profile_id)
            if network is not None:
                await self.network.verify_exit(network, proxy_check.LAUNCH_TIMEOUT * 2)
                current_ip = network.exit_ip
                if current_ip:
                    node_check = network.node.get("check") or {}
                    try:
                        loc = await asyncio.to_thread(proxy_check.locate, current_ip)
                        current_country = loc.country
                        current_city = loc.city
                    except proxy_check.LocationUnavailable:
                        if node_check.get("exit_ip") == current_ip:
                            current_country = node_check.get("country_iso")
                            current_city = node_check.get("city")
                    if current_city is None and node_check.get("exit_ip") == current_ip:
                        current_city = node_check.get("city")
                    network.exit_country = current_country
                    network.exit_city = current_city

                    if profile.ip_drift_guard and not allow_ip_drift:
                        ip_changed = bool(
                            profile.last_exit_ip and profile.last_exit_ip != current_ip
                        )
                        country_changed = bool(
                            profile.last_exit_country
                            and current_country
                            and profile.last_exit_country.upper() != current_country.upper()
                        )
                        if ip_changed or country_changed:
                            raise ExitIpDriftError(
                                previous_ip=profile.last_exit_ip,
                                previous_country=profile.last_exit_country,
                                current_ip=current_ip,
                                current_country=current_country,
                                country_changed=country_changed,
                            )

            profile_dir = profile_data_path(self, profile)
            profile.storage_path = str(profile_dir)
            ensure_profile_runtime_dirs(profile_dir)

            parsed_iso = parse_isolation(profile.isolation_config)
            if parsed_iso is None:
                iso = isolation_from_legacy_row(
                    profile.browser_settings.model_dump(), profile.fingerprint, policy
                )
            else:
                iso = parsed_iso

            target_major = (
                (iso.kernel_version or policy.recommended_camoufox_major or DEFAULT_FIREFOX_MAJOR)
                if iso.kernel_family == "firefox"
                else (iso.kernel_version or policy.recommended_chrome_major or DEFAULT_CHROME_MAJOR)
            )
            if profile.fingerprint:
                pin = normalize_pinned_fingerprint(
                    dict(profile.fingerprint),
                    os_hint=iso.os,
                    chrome_major=target_major,
                    kernel_family=iso.kernel_family,
                    kernel_brand=iso.kernel_brand,
                    kernel_version=iso.kernel_version,
                )
                iso.pinned_fingerprint = pin
                iso.fingerprint_hash = compute_fingerprint_hash(pin)
                profile.fingerprint = pin
            elif not iso.pinned_fingerprint:
                hashes, preset_ids, signatures = await self._existing_isolation_sets(
                    exclude_profile_id=profile_id
                )
                allocated = allocate_isolation(
                    os_choice=iso.os,
                    tier=iso.tier,
                    existing_hashes=hashes,
                    policy=policy,
                    existing_preset_ids=preset_ids,
                    existing_signatures=signatures,
                    kernel_family=iso.kernel_family,
                    kernel_brand=iso.kernel_brand,
                    kernel_version=iso.kernel_version,
                    kernel_id=iso.kernel_id,
                    os_version=iso.os_version,
                    architecture=iso.architecture,
                    webrtc_policy=iso.webrtc_policy,
                    canvas_policy=iso.canvas_policy,
                    webgl_policy=iso.webgl_policy,
                    audio_policy=iso.audio_policy,
                    client_rects_policy=iso.client_rects_policy,
                    fonts_policy=iso.fonts_policy,
                    media_devices_policy=iso.media_devices_policy,
                    speech_voices_policy=iso.speech_voices_policy,
                    locale_mode=iso.locale_mode,
                    languages=iso.languages,
                    timezone_mode=iso.timezone_mode,
                    timezone=iso.timezone,
                    geolocation_mode=iso.geolocation_mode,
                    geolocation=iso.geolocation,
                    do_not_track=iso.do_not_track,
                    port_scan_protection=iso.port_scan_protection,
                    port_scan_allowlist=iso.port_scan_allowlist,
                    startup_urls=iso.startup_urls,
                    install_webrtc_guard=iso.install_webrtc_guard,
                    window_size=iso.window_size,
                )
                iso = allocated
                profile.fingerprint = dict(allocated.pinned_fingerprint)

            profile.isolation_config = iso.model_dump(mode="json")
            profile.fingerprint_hash = iso.fingerprint_hash or profile.fingerprint_hash

            # Resolve runtime browser kernel (embedded Chromium vs external Camoufox/Firefox/Chrome)
            kernel_registry = KernelRegistry(self.storage.db._connection)
            resolved_kernel = kernel_registry.resolve_for_isolation(
                kernel_family=iso.kernel_family,
                kernel_brand=iso.kernel_brand,
                kernel_version=iso.kernel_version,
                kernel_id=iso.kernel_id,
            )
            self._align_gecko_version_to_runtime(
                profile, iso, resolved_kernel.family, resolved_kernel.major
            )

            internal_payload = compile_session_payload(
                profile,
                iso,
                policy,
                network=network,
                exit_ip=current_ip,
                exit_country=current_country,
                exit_city=current_city,
                include_proxy_secrets=True,
                kernel_descriptor=resolved_kernel.model_dump(),
                launch_mode=resolved_kernel.launch_mode,
            )

            external_proc = None
            if resolved_kernel.launch_mode == "external":
                external_proc = await launch_external_kernel(
                    profile_id=profile_id,
                    profile_dir=profile_dir,
                    kernel=resolved_kernel,
                    payload=internal_payload,
                    policy=policy,
                )

            payload = compile_session_payload(
                profile,
                iso,
                policy,
                network=network,
                exit_ip=current_ip,
                exit_country=current_country,
                exit_city=current_city,
                include_proxy_secrets=include_proxy_secrets,
                kernel_descriptor=resolved_kernel.model_dump(),
                launch_mode=resolved_kernel.launch_mode,
                process_id=external_proc.pid if external_proc is not None else None,
            )

            profile.last_used = datetime.now()
            profile.updated_at = profile.last_used
            await self.storage.set_launch_pin(
                profile_id,
                profile.fingerprint,
                profile.last_used,
                isolation_config=profile.isolation_config,
                fingerprint_hash=profile.fingerprint_hash,
            )

            await self.storage.log_usage(
                UsageStats(
                    profile_id=profile_id,
                    action="launch_browser",
                    details={
                        "engine": resolved_kernel.id,
                        "kernel_family": resolved_kernel.family,
                        "launch_mode": resolved_kernel.launch_mode,
                    },
                )
            )

            self.browser_sessions.start_heartbeat()
            if external_proc is not None:
                await self.browser_sessions.launch(
                    profile_id,
                    payload,
                    on_exit=self._on_browser_exit,
                    network=network,
                    external_process=external_proc,
                )
            else:
                await self.browser_sessions.launch(
                    profile_id,
                    payload,
                    on_exit=self._on_browser_exit,
                    network=network,
                )

            if network is not None and network.exit_ip:
                await self.storage.set_last_exit(
                    profile_id,
                    network.exit_ip,
                    current_country,
                    datetime.now(),
                )
            return payload
        except (Exception, asyncio.CancelledError):
            if external_proc is not None:
                owner = self.browser_sessions.active_sessions.get(profile_id)
                if owner is None or owner.external_process is not external_proc:
                    try:
                        await external_proc.close()
                    except Exception as exc:  # noqa: BLE001
                        logger.warning(f"Failed to stop external kernel for {profile_id}: {exc}")
            if network is not None:
                owner = self.browser_sessions.active_sessions.get(profile_id)
                if owner is None or owner.network is not network:
                    try:
                        await network.close()
                    except Exception as exc:  # noqa: BLE001
                        logger.warning(f"Failed to stop the network for {profile_id}: {exc}")
            if not self.browser_sessions.is_live(profile_id):
                await self._release_lease_quietly(profile_id)
            raise

    @staticmethod
    def _align_gecko_version_to_runtime(
        profile: Profile,
        iso: ProfileIsolation,
        kernel_family: str,
        runtime_major: int | None,
    ) -> None:
        """Make the pinned Firefox UA report the Gecko release that will actually run.

        Without this a profile with no recorded kernel version keeps the default
        ``Firefox/136`` UA while e.g. Camoufox 156 launches, and the claimed version
        contradicts the engine's real JS/CSS feature set.
        """
        if kernel_family != "firefox" or not runtime_major:
            return
        pin = dict(iso.pinned_fingerprint or profile.fingerprint or {})
        ua = pin.get("user_agent")
        if not isinstance(ua, str) or not ua:
            return
        aligned_ua = align_firefox_user_agent(ua, runtime_major)
        if aligned_ua == ua and pin.get("kernel_version") == runtime_major:
            return
        pin["user_agent"] = aligned_ua
        if "navigator.userAgent" in pin:
            pin["navigator.userAgent"] = aligned_ua
        pin["chrome_major"] = runtime_major
        pin["kernel_version"] = runtime_major
        if iso.kernel_version is not None:
            iso.kernel_version = runtime_major
        iso.pinned_fingerprint = pin
        iso.fingerprint_hash = compute_fingerprint_hash(pin)
        profile.fingerprint = pin
        profile.isolation_config = iso.model_dump(mode="json")
        profile.fingerprint_hash = iso.fingerprint_hash or profile.fingerprint_hash

    async def release_session(self, profile_id: str) -> dict[str, Any]:
        """Stop the profile's dedicated proxy runtime, untrack session, and release lease."""
        return await self.close_browser(profile_id)

    async def launch_browser(
        self,
        profile_id: str,
        headless: bool = False,
        window_size: str | None = None,
        allow_ip_drift: bool = False,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Prepare a profile session and return a credential-safe launch summary."""
        already = self.browser_sessions.is_running(profile_id)
        payload = await self.prepare_session(
            profile_id,
            allow_ip_drift=allow_ip_drift,
            include_proxy_secrets=False,
        )
        session = self.browser_sessions.active_sessions.get(profile_id)
        if already:
            return {
                "status": "already_running",
                "profile_id": profile_id,
                "message": "Browser is already running for this profile",
                "process_id": session.process_id if session else None,
                "camoufox_options": payload,
            }
        return {
            "status": "launched",
            "profile_id": profile_id,
            "message": "Browser launched successfully",
            "process_id": session.process_id if session else None,
            "camoufox_options": payload,
        }

    def _cleanup_runtime_tmp(self, profile_id: str) -> None:
        tmp_dir = self.profiles_dir / f"profile_{profile_id}" / ".runtime" / "tmp"
        if tmp_dir.is_dir() and not tmp_dir.is_symlink():
            shutil.rmtree(tmp_dir, ignore_errors=True)

    async def _on_browser_exit(self, profile_id: str) -> None:
        """Record usage and clean per-profile temp files when a browser exits."""
        self._cleanup_runtime_tmp(profile_id)
        try:
            await self.storage.log_usage(
                UsageStats(profile_id=profile_id, action="close_browser", details={"forced": False})
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"Failed to log browser exit for {profile_id}: {exc}")

    async def close_browser(self, profile_id: str) -> dict[str, Any]:
        """Close the browser running for a profile, clean temp dir, and hand its lease back."""
        closed = await self.browser_sessions.close_and_release(profile_id)
        if not closed:
            return {
                "status": "not_running",
                "profile_id": profile_id,
                "message": "Browser is not running for this profile",
            }
        self._cleanup_runtime_tmp(profile_id)
        await self.storage.log_usage(
            UsageStats(profile_id=profile_id, action="close_browser", details={"forced": True})
        )
        return {
            "status": "closed",
            "profile_id": profile_id,
            "message": "Browser closed successfully",
        }

    async def get_active_browsers(self) -> list[dict[str, Any]]:
        return self.browser_sessions.list_active()

    async def close_all_browsers(self) -> dict[str, Any]:
        active_ids = list(self.browser_sessions.active_sessions)
        count = await self.browser_sessions.close_all()
        for pid in active_ids:
            self._cleanup_runtime_tmp(pid)
        return {
            "status": "completed",
            "closed_count": count,
            "errors": [],
            "message": f"Closed {count} browsers",
        }

    async def _release_lease_quietly(self, profile_id: str) -> None:
        try:
            await self.storage.release_lease(profile_id, self.lease_holder)
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"Failed to release the lease on {profile_id}: {exc}")

    async def release_all_leases(self) -> None:
        try:
            holders = await self.storage.get_lease_holders()
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"Could not enumerate leases to release on shutdown: {exc}")
            return
        for entry in holders:
            if entry.get("locked_by") != self.lease_holder:
                continue
            if self.browser_sessions.is_live(entry["id"]):
                continue
            await self._release_lease_quietly(entry["id"])
