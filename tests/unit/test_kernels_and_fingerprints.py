"""Unit tests for multi-kernel registry, AdsPower-style fingerprint controls, OS/kernel switching, and batch creation."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import stat
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from camoufox_pm.core.isolation import (
    BUILTIN_POLICY,
    ProfileIsolation,
    allocate_isolation,
    build_kernel_user_agent,
    compile_session_payload,
)
from camoufox_pm.core.kernels import (
    KernelInfo,
    KernelRegistry,
    KernelUnavailableError,
    LocalProxyAuthRelay,
    _build_camoufox_env_chunks,
    _write_firefox_user_js,
    launch_external_kernel,
)
from camoufox_pm.core.models import Profile


@pytest.fixture(autouse=True)
def isolate_kernel_discovery(monkeypatch):
    """Never discover or execute the developer's installed browsers in unit tests."""
    monkeypatch.setattr("camoufox_pm.core.kernels._discover_camoufox_kernels", lambda: [])
    monkeypatch.setattr("camoufox_pm.core.kernels._discover_system_browsers", lambda: [])
    monkeypatch.delenv("CPM_EMBEDDED_CHROMIUM_VERSION", raising=False)


def test_build_kernel_user_agent_covers_chrome_edge_and_firefox_across_windows_and_macos():
    win_chrome = build_kernel_user_agent(
        "windows", kernel_family="chromium", kernel_brand="chrome", kernel_version=134
    )
    assert "Windows NT 10.0; Win64; x64" in win_chrome
    assert "Chrome/134.0.0.0" in win_chrome
    assert "Edg/" not in win_chrome

    mac_edge = build_kernel_user_agent(
        "macos", kernel_family="chromium", kernel_brand="edge", kernel_version=132
    )
    assert "Macintosh; Intel Mac OS X 10_15_7" in mac_edge
    assert "Chrome/132.0.0.0" in mac_edge
    assert "Edg/132.0.0.0" in mac_edge

    win_ff = build_kernel_user_agent(
        "windows", kernel_family="firefox", kernel_brand="camoufox", kernel_version=158
    )
    assert "Windows NT 10.0; Win64; x64; rv:158.0" in win_ff
    assert "Firefox/158.0" in win_ff
    assert "Chrome/" not in win_ff

    mac_ff = build_kernel_user_agent(
        "macos", kernel_family="firefox", kernel_brand="firefox", kernel_version=136
    )
    assert "Macintosh; Intel Mac OS X 10.15; rv:136.0" in mac_ff
    assert "Firefox/136.0" in mac_ff


def test_allocate_and_compile_rich_fingerprint_options():
    iso = allocate_isolation(
        os_choice="windows",
        os_version="10.0.0",
        architecture="x86",
        kernel_family="chromium",
        kernel_brand="edge",
        kernel_version=134,
        tier="strict",
        policy=BUILTIN_POLICY,
        webrtc_policy="spoof_exit",
        canvas_policy="session_noise",
        webgl_policy="stable_hardware",
        audio_policy="off",
        client_rects_policy="stable_hardware",
        fonts_policy="os_preset",
        media_devices_policy="spoof",
        speech_voices_policy="os_preset",
        locale_mode="fixed",
        languages=["ja-JP", "ja", "en-US"],
        timezone_mode="fixed",
        timezone="Asia/Tokyo",
        geolocation_mode="custom",
        geolocation={"latitude": 35.6762, "longitude": 139.6503, "accuracy": 20},
        do_not_track="on",
        port_scan_protection=True,
        port_scan_allowlist=[3000],
        startup_urls=["whoer.net", "https://browserleaks.com"],
        fingerprint_overrides={
            "screen_width": 2560,
            "screen_height": 1440,
            "hardware_concurrency": 12,
            "device_memory": 8,
            "media_devices": {"audioinput": 2, "audiooutput": 2, "videoinput": 1},
        },
    )

    assert iso.os == "windows"
    assert iso.os_version == "10.0.0"
    assert iso.kernel_family == "chromium"
    assert iso.kernel_brand == "edge"
    assert iso.kernel_version == 134
    assert iso.startup_urls == ["https://whoer.net", "https://browserleaks.com"]
    assert iso.pinned_fingerprint["screen_width"] == 2560
    assert iso.pinned_fingerprint["hardware_concurrency"] == 12
    assert "Edg/134.0.0.0" in iso.pinned_fingerprint["user_agent"]
    assert len(iso.pinned_fingerprint["client_rects_seed"]) == 32

    profile = Profile(name="RichWinEdge")
    payload = compile_session_payload(profile, iso, BUILTIN_POLICY)
    assert payload["launch_mode"] == "embedded"
    assert payload["startup_urls"] == ["https://whoer.net", "https://browserleaks.com"]
    assert payload["isolation"]["kernel_brand"] == "edge"
    assert payload["isolation"]["kernel_version"] == 134
    assert payload["isolation"]["geolocation"] == {
        "latitude": 35.6762,
        "longitude": 139.6503,
        "accuracy": 20.0,
    }
    assert payload["isolation"]["do_not_track"] == "on"
    assert payload["isolation"]["port_scan_allowlist"] == [3000]


@pytest.mark.asyncio
async def test_edit_profile_switches_os_and_kernel_and_preserves_dedup(profile_manager):
    created = await profile_manager.create_profile(
        name="Switchable",
        isolation={
            "os": "macos",
            "kernel_family": "chromium",
            "kernel_brand": "chrome",
            "kernel_version": 136,
        },
    )
    assert created.isolation_config["os"] == "macos"
    assert created.fingerprint["platform"] == "MacIntel"

    # Switch OS from macOS -> Windows and kernel from Chrome -> Edge 132
    updated = await profile_manager.update_profile(
        created.id,
        {
            "isolation": {
                "os": "windows",
                "os_version": "15.0.0",
                "kernel_family": "chromium",
                "kernel_brand": "edge",
                "kernel_version": 132,
                "timezone_mode": "fixed",
                "timezone": "America/New_York",
                "startup_urls": ["https://example.com"],
            }
        },
    )
    assert updated is not None
    assert updated.isolation_config["os"] == "windows"
    assert updated.isolation_config["kernel_brand"] == "edge"
    assert updated.isolation_config["kernel_version"] == 132
    assert updated.fingerprint["platform"] == "Win32"
    assert "Edg/132.0.0.0" in updated.fingerprint["user_agent"]
    assert updated.isolation_config["timezone"] == "America/New_York"
    assert updated.isolation_config["startup_urls"] == ["https://example.com"]

    # Switch kernel to Firefox / Camoufox while keeping Windows hardware
    hw_renderer = updated.fingerprint["webgl_renderer"]
    switched_ff = await profile_manager.update_profile(
        created.id,
        {
            "isolation": {
                "kernel_family": "firefox",
                "kernel_brand": "camoufox",
                "kernel_version": 158,
            }
        },
    )
    assert switched_ff is not None
    assert switched_ff.isolation_config["kernel_family"] == "firefox"
    assert switched_ff.isolation_config["kernel_brand"] == "camoufox"
    assert "Firefox/158.0" in switched_ff.fingerprint["user_agent"]
    assert switched_ff.fingerprint["webgl_renderer"] == hw_renderer


@pytest.mark.asyncio
async def test_batch_create_profiles_produces_unique_fingerprints_and_sequential_names(
    profile_manager,
):
    result = await profile_manager.batch_create_profiles(
        name_prefix="StoreUS",
        count=5,
        start_index=3,
        tags=["batch", "us"],
        isolation={
            "os": "windows",
            "kernel_family": "chromium",
            "kernel_brand": "chrome",
            "kernel_version": 135,
            "timezone_mode": "fixed",
            "timezone": "America/New_York",
        },
    )
    assert result["total_requested"] == 5
    assert result["created_count"] == 5
    assert result["failed"] == []

    names = [p.name for p in result["created"]]
    assert names == ["StoreUS-03", "StoreUS-04", "StoreUS-05", "StoreUS-06", "StoreUS-07"]
    hashes = {p.fingerprint_hash for p in result["created"]}
    assert len(hashes) == 5
    for prof in result["created"]:
        assert profile_manager.network.binding_node_id(prof.id) is None and prof.proxy is None
        iso = ProfileIsolation.model_validate(prof.isolation_config)
        assert iso.os == "windows"
        assert iso.kernel_version == 135
        assert iso.timezone == "America/New_York"


@pytest.mark.asyncio
async def test_kernel_registry_custom_crud_and_missing_firefox_error(
    storage, tmp_path, monkeypatch
):
    # Isolate discovery from host binaries
    monkeypatch.setattr("camoufox_pm.core.kernels._discover_camoufox_kernels", lambda: [])
    monkeypatch.setattr("camoufox_pm.core.kernels._discover_system_browsers", lambda: [])

    registry = KernelRegistry(storage.db._connection)
    initial = registry.list_kernels()
    assert len(initial) == 1
    assert initial[0].id == "embedded-chromium"
    assert initial[0].is_default is True

    with pytest.raises(KernelUnavailableError) as exc_info:
        registry.resolve_for_isolation(kernel_family="firefox", kernel_brand="camoufox")
    assert exc_info.value.code == "firefox_kernel_missing"

    fake_bin = tmp_path / "fake-camoufox"
    fake_bin.write_text("#!/bin/sh\necho 'Mozilla Firefox 158.0.1'\n", encoding="utf-8")
    if os.name != "nt":
        fake_bin.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)

    custom = registry.register_custom_kernel(
        name="My Camoufox 158",
        family="firefox",
        brand="camoufox",
        executable_path=str(fake_bin),
        version="158.0.1",
    )
    assert custom.id.startswith("custom:")
    assert custom.family == "firefox"
    assert custom.major == 158
    assert custom.available is True

    resolved = registry.resolve_for_isolation(kernel_family="firefox", kernel_brand="camoufox")
    assert resolved.id == custom.id
    assert resolved.launch_mode == "external"

    updated_default = registry.set_default_kernel(custom.id)
    assert updated_default.is_default is True

    assert registry.remove_custom_kernel(custom.id) is True
    assert registry.list_kernels()[0].is_default is True


def test_firefox_user_js_and_camoufox_env_chunks_enforce_isolation(tmp_path):
    iso = allocate_isolation(
        os_choice="windows",
        kernel_family="firefox",
        kernel_brand="camoufox",
        kernel_version=158,
        webrtc_policy="block",
        do_not_track="on",
        geolocation_mode="custom",
        geolocation={"latitude": 40.7128, "longitude": -74.006, "accuracy": 25},
        startup_urls=["https://browserleaks.com"],
    )
    payload = compile_session_payload(Profile(name="GeckoTest"), iso, BUILTIN_POLICY)

    gecko_dir = tmp_path / "gecko-profile"
    gecko_dir.mkdir()
    _write_firefox_user_js(gecko_dir, payload, BUILTIN_POLICY, proxy_port=24567)
    user_js = (gecko_dir / "user.js").read_text(encoding="utf-8")
    assert 'user_pref("network.proxy.type", 1);' in user_js
    assert 'user_pref("network.proxy.http_port", 24567);' in user_js
    assert 'user_pref("network.trr.mode", 5);' in user_js
    assert 'user_pref("media.peerconnection.enabled", false);' in user_js
    assert 'user_pref("privacy.donottrackheader.enabled", true);' in user_js
    _write_firefox_user_js(gecko_dir, payload, BUILTIN_POLICY, proxy_port=None)
    assert 'user_pref("network.proxy.type", 5);' in (gecko_dir / "user.js").read_text("utf-8")

    chunks = _build_camoufox_env_chunks(payload)
    assert "CAMOU_CONFIG_1" in chunks
    joined = "".join(chunks[f"CAMOU_CONFIG_{i}"] for i in range(1, len(chunks) + 1))
    parsed = json.loads(joined)
    assert parsed["navigator.platform"] == "Win32"
    assert parsed["timezone"] == "America/Los_Angeles"
    assert parsed["geolocation:latitude"] == 40.7128
    assert "Firefox/158.0" in parsed["navigator.userAgent"]


@pytest.mark.asyncio
async def test_custom_native_version_requires_probe_and_unchanged_binary(
    storage, tmp_path, monkeypatch
):
    executable = tmp_path / "native-chrome"
    executable.write_text("not executed", encoding="utf-8")
    executable.chmod(0o700)
    probe = Mock(return_value="140.0.7339.1")
    monkeypatch.setattr("camoufox_pm.core.kernels.probe_native_chromium_version", probe)
    registry = KernelRegistry(storage.db._connection)
    registered = registry.register_custom_kernel(
        name="Native Chrome",
        family="chromium",
        brand="chrome",
        executable_path=str(executable),
        version="136.0.0.0",
    )
    assert registered.version == "140.0.7339.1"
    assert registered.major == 140
    assert registered.supported_versions == [140]
    probe.assert_called_once_with(executable)

    # GET/list never runs a registered executable; stale DB labels cannot win.
    config = registry._read_config()
    record = config["custom_kernels"][0]
    assert record["version_verified"] is True
    assert record["version_size"] == executable.stat().st_size
    assert record["version_mtime_ns"] == executable.stat().st_mtime_ns
    record["major"] = 136
    registry._write_config(config)
    probe.side_effect = AssertionError("listing must not execute custom binaries")
    assert registry.get_kernel(registered.id).major == 140
    assert probe.call_count == 1

    # A browser update invalidates the old verified version, even at the same path.
    executable.write_text("new binary version - not executed", encoding="utf-8")
    changed = registry.get_kernel(registered.id)
    assert changed.version == "unknown"
    assert changed.major is None
    assert changed.supported_versions == []
    assert probe.call_count == 1

    # Explicit re-registration probes the new file and restores a trustworthy version.
    probe.side_effect = None
    probe.return_value = "141.0.7390.1"
    updated = registry.register_custom_kernel(
        name="Updated native Chrome",
        family="chromium",
        brand="chrome",
        executable_path=str(executable),
        version="136.0.0.0",
    )
    assert updated.version == "141.0.7390.1"
    assert updated.major == 141

    # Existing pre-fix registrations carry unverified caller-provided versions.
    config = registry._read_config()
    for item in config["custom_kernels"]:
        for key in ("version_verified", "version_size", "version_mtime_ns", "version_inode"):
            item.pop(key, None)
    registry._write_config(config)
    assert registry.get_kernel(updated.id).version == "unknown"
    assert registry.get_kernel(updated.id).major is None


@pytest.mark.asyncio
async def test_custom_native_probe_failure_never_uses_supplied_version(
    storage, tmp_path, monkeypatch
):
    executable = tmp_path / "native-chrome"
    executable.write_text("not executed", encoding="utf-8")
    executable.chmod(0o700)
    monkeypatch.setattr("camoufox_pm.core.kernels.probe_native_chromium_version", lambda _path: "")
    registered = KernelRegistry(storage.db._connection).register_custom_kernel(
        name="Unversioned native Chrome",
        family="chromium",
        brand="chrome",
        executable_path=str(executable),
        version="136.0.0.0",
    )
    assert registered.version == "unknown"
    assert registered.major is None
    assert registered.supported_versions == []


@pytest.mark.parametrize(
    ("version", "expected_version", "expected_major"),
    [
        (None, "unknown", None),
        ("", "unknown", None),
        ("136", "unknown", None),
        ("134.0.6998", "unknown", None),
        ("134.0.6998.205-extra", "unknown", None),
        ("１３４.0.6998.205", "unknown", None),
        ("49.0.0.0", "unknown", None),
        ("134.0.6998.205", "134.0.6998.205", 134),
        (" 140.0.7339.1 ", "140.0.7339.1", 140),
    ],
)
def test_embedded_catalog_uses_only_real_host_version(
    monkeypatch, version, expected_version, expected_major
):
    if version is not None:
        monkeypatch.setenv("CPM_EMBEDDED_CHROMIUM_VERSION", version)
    kernel = KernelRegistry().list_kernels()[0]
    assert kernel.id == "embedded-chromium"
    assert kernel.version == expected_version
    assert kernel.major == expected_major
    assert kernel.supported_versions == ([expected_major] if expected_major is not None else [])
    assert "spoofing" not in kernel.description


def test_explicit_kernel_must_match_profile_family(monkeypatch):
    chrome = KernelInfo(
        id="system:chrome",
        name="Chrome",
        family="chromium",
        brand="chrome",
        version="140.0.7339.1",
        major=140,
        launch_mode="external",
        source="system",
        executable_path="/not-launched/chrome",
    )
    firefox = KernelInfo(
        id="system:firefox",
        name="Firefox",
        family="firefox",
        brand="firefox",
        version="145.0",
        major=145,
        launch_mode="external",
        source="system",
        executable_path="/not-launched/firefox",
    )
    registry = KernelRegistry()
    monkeypatch.setattr(registry, "list_kernels", lambda: [chrome, firefox])
    for kernel, wrong_family in [(chrome, "firefox"), (firefox, "chromium")]:
        with pytest.raises(KernelUnavailableError) as exc_info:
            registry.resolve_for_isolation(kernel_id=kernel.id, kernel_family=wrong_family)
        assert exc_info.value.code == "kernel_family_mismatch"
        assert exc_info.value.status == 409
    assert registry.resolve_for_isolation(kernel_id=chrome.id, kernel_family="chromium") is chrome
    assert registry.resolve_for_isolation(kernel_id=firefox.id, kernel_family="firefox") is firefox


@pytest.mark.asyncio
@pytest.mark.parametrize("brand", ["chrome", "edge"])
@pytest.mark.parametrize("source", ["system", "custom"])
@pytest.mark.parametrize("host_timezone", [None, "Asia/Taipei"])
async def test_external_chromium_keeps_native_identity_and_system_route(
    tmp_path, monkeypatch, brand, source, host_timezone
):
    fake_bin = tmp_path / "native-browser"
    fake_bin.write_text("not executed", encoding="utf-8")
    fake_bin.chmod(0o700)
    spawn = AsyncMock(return_value=SimpleNamespace(pid=321, returncode=0))
    monkeypatch.setattr("camoufox_pm.core.kernels.asyncio.create_subprocess_exec", spawn)
    monkeypatch.setenv("HTTP_PROXY", "http://host-proxy.invalid:3128")
    if host_timezone is None:
        monkeypatch.delenv("TZ", raising=False)
    else:
        monkeypatch.setenv("TZ", host_timezone)
    kernel = KernelInfo(
        id=f"{source}:{brand}",
        name="Native browser",
        family="chromium",
        brand=brand,
        version="140.0.7339.1",
        major=140,
        source=source,
        launch_mode="external",
        executable_path=str(fake_bin),
    )
    payload = {
        "isolation": {
            "os": "windows",
            "timezone": "America/Los_Angeles",
            "languages": ["ja-JP", "ja"],
            "pinned_fingerprint": {"user_agent": "Spoofed-User-Agent"},
        },
        "startup_urls": ["https://example.invalid/login"],
    }
    owned = []
    try:
        for profile_id in ["one", "two"]:
            owned.append(
                await launch_external_kernel(
                    profile_id=profile_id,
                    profile_dir=tmp_path / profile_id,
                    kernel=kernel,
                    payload=payload,
                    policy=BUILTIN_POLICY,
                )
            )
        assert spawn.await_count == 2
        user_dirs = set()
        for call in spawn.await_args_list:
            args, kwargs = call
            assert args[0] == str(fake_bin)
            assert args[-1] == "https://example.invalid/login"
            assert not any(
                arg.startswith(
                    (
                        "--user-agent",
                        "--lang",
                        "--remote-debugging",
                        "--enable-automation",
                        "--headless",
                        "--proxy-server",
                        "--no-proxy-server",
                        "--host-resolver-rules",
                    )
                )
                for arg in args
            )
            assert "--disable-quic" in args
            assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in args
            user_dir = next(
                arg.split("=", 1)[1] for arg in args if arg.startswith("--user-data-dir=")
            )
            user_dirs.add(user_dir)
            assert kwargs["env"].get("TZ") == host_timezone
            assert kwargs["env"]["HTTP_PROXY"] == "http://host-proxy.invalid:3128"
        assert user_dirs == {
            str(tmp_path / "one" / "chromium-external"),
            str(tmp_path / "two" / "chromium-external"),
        }
        if os.name != "nt":
            for profile_id in ["one", "two"]:
                assert (tmp_path / profile_id / "chromium-external").stat().st_mode & 0o777 == 0o700
    finally:
        for process in owned:
            await process.close()


@pytest.mark.asyncio
async def test_external_chromium_keeps_authenticated_fail_closed_proxy(tmp_path, monkeypatch):
    fake_bin = tmp_path / "native-browser"
    fake_bin.write_text("not executed", encoding="utf-8")
    fake_bin.chmod(0o700)
    spawn = AsyncMock(return_value=SimpleNamespace(pid=321, returncode=0))
    monkeypatch.setattr("camoufox_pm.core.kernels.asyncio.create_subprocess_exec", spawn)
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
        monkeypatch.setenv(key, "host-setting")
        monkeypatch.setenv(key.lower(), "host-setting")
    relays = []

    class FakeRelay:
        def __init__(self, host, port, username, password):
            self.upstream = (host, port, username, password)
            self.close = AsyncMock()
            relays.append(self)

        async def start(self):
            return 25443

    monkeypatch.setattr("camoufox_pm.core.kernels.LocalProxyAuthRelay", FakeRelay)
    kernel = KernelInfo(
        id="system:chrome",
        name="Chrome",
        family="chromium",
        brand="chrome",
        version="140.0.7339.1",
        source="system",
        launch_mode="external",
        executable_path=str(fake_bin),
    )
    owned = await launch_external_kernel(
        profile_id="proxy-profile",
        profile_dir=tmp_path / "proxy-profile",
        kernel=kernel,
        payload={
            "isolation": {"pinned_fingerprint": {"user_agent": "Spoofed-UA"}},
            "proxy": {"host": "127.0.0.1", "port": 31337, "username": "u", "password": "p"},
        },
        policy=BUILTIN_POLICY,
    )
    try:
        args, kwargs = spawn.await_args
        assert "--proxy-server=http://127.0.0.1:25443" in args
        assert "--proxy-bypass-list=<-loopback>" in args
        assert "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1" in args
        assert not any("DIRECT" in arg or arg.startswith("--user-agent") for arg in args)
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
            assert key not in kwargs["env"]
            assert key.lower() not in kwargs["env"]
        assert relays[0].upstream == ("127.0.0.1", 31337, "u", "p")
    finally:
        await owned.close()
    relays[0].close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("brand", ["firefox", "camoufox"])
async def test_external_gecko_retains_existing_profile_identity(tmp_path, monkeypatch, brand):
    fake_bin = tmp_path / "gecko-browser"
    fake_bin.write_text("not executed", encoding="utf-8")
    fake_bin.chmod(0o700)
    spawn = AsyncMock(return_value=SimpleNamespace(pid=321, returncode=0))
    monkeypatch.setattr("camoufox_pm.core.kernels.asyncio.create_subprocess_exec", spawn)
    iso = allocate_isolation(
        os_choice="windows",
        kernel_family="firefox",
        kernel_brand=brand,
        kernel_version=158,
        timezone="America/New_York",
    )
    payload = compile_session_payload(Profile(name="Gecko regression"), iso, BUILTIN_POLICY)
    kernel = KernelInfo(
        id=f"custom:{brand}",
        name="Gecko",
        family="firefox",
        brand=brand,
        version="158.0",
        source="custom",
        launch_mode="external",
        executable_path=str(fake_bin),
    )
    owned = await launch_external_kernel(
        profile_id="gecko",
        profile_dir=tmp_path / "gecko",
        kernel=kernel,
        payload=payload,
        policy=BUILTIN_POLICY,
    )
    try:
        args, kwargs = spawn.await_args
        assert args[:4] == (
            str(fake_bin),
            "-no-remote",
            "-profile",
            str(tmp_path / "gecko" / "gecko-profile"),
        )
        assert kwargs["env"]["TZ"] == "America/New_York"
        user_js = (tmp_path / "gecko" / "gecko-profile" / "user.js").read_text("utf-8")
        assert '"general.useragent.override"' in user_js
        assert "Firefox/158.0" in user_js
        if brand == "camoufox":
            assert "CAMOU_CONFIG_1" in kwargs["env"]
    finally:
        await owned.close()


@pytest.mark.asyncio
async def test_local_proxy_auth_relay_injects_basic_credentials_and_pipes_traffic():
    received_headers: list[bytes] = []

    async def upstream_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            block = await reader.readuntil(b"\r\n\r\n")
            received_headers.append(block)
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\nPING-OK")
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    upstream = await asyncio.start_server(upstream_handler, "127.0.0.1", 0)
    upstream_port = upstream.sockets[0].getsockname()[1]
    relay = LocalProxyAuthRelay("127.0.0.1", upstream_port, "u_test", "p_secret")
    try:
        relay_port = await relay.start()
        reader, writer = await asyncio.open_connection("127.0.0.1", relay_port)
        writer.write(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
        await writer.drain()
        reply = await reader.read(1024)
        writer.close()
        await writer.wait_closed()

        assert b"200 Connection Established" in reply
        assert b"PING-OK" in reply
        expected_token = base64.b64encode(b"u_test:p_secret").decode("ascii")
        assert f"Proxy-Authorization: Basic {expected_token}".encode("ascii") in received_headers[0]
    finally:
        await relay.close()
        upstream.close()
        await upstream.wait_closed()


def test_gecko_webgl_identity_converts_chromium_angle_strings():
    from camoufox_pm.core.isolation import gecko_webgl_identity

    assert gecko_webgl_identity(
        "Google Inc. (Apple)",
        "ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)",
        "macos",
    ) == ("Apple", "Apple M3, or similar")
    assert gecko_webgl_identity(
        "Google Inc. (NVIDIA)",
        "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)",
        "windows",
    ) == (
        "Google Inc. (NVIDIA)",
        "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0), or similar",
    )
    assert gecko_webgl_identity(
        "Google Inc. (Intel)",
        "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
        "linux",
    ) == ("Intel", "Mesa Intel(R) UHD Graphics 620 (KBL GT2), or similar")
    # Already Gecko-shaped values pass through untouched.
    assert gecko_webgl_identity("Apple", "Apple M1, or similar", "macos") == (
        "Apple",
        "Apple M1, or similar",
    )


def test_align_firefox_user_agent_rewrites_only_version_tokens():
    from camoufox_pm.core.isolation import align_firefox_user_agent

    ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0"
    assert align_firefox_user_agent(ua, 156) == (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:156.0) Gecko/20100101 Firefox/156.0"
    )


def test_prepare_session_aligns_gecko_ua_with_resolved_kernel():
    from camoufox_pm.core.profile_manager import ProfileManager

    iso = allocate_isolation(
        os_choice="macos", kernel_family="firefox", kernel_brand="camoufox", kernel_version=136
    )
    profile = Profile(name="Gecko", fingerprint=dict(iso.pinned_fingerprint))
    ProfileManager._align_gecko_version_to_runtime(profile, iso, "firefox", 156)
    assert "Firefox/156.0" in iso.pinned_fingerprint["user_agent"]
    assert "rv:156.0" in profile.fingerprint["user_agent"]
    assert iso.kernel_version == 156
    assert profile.isolation_config["pinned_fingerprint"]["kernel_version"] == 156

    # Chromium kernels are never touched here.
    chrome_iso = allocate_isolation(os_choice="macos", kernel_family="chromium")
    before = dict(chrome_iso.pinned_fingerprint)
    ProfileManager._align_gecko_version_to_runtime(
        Profile(name="C", fingerprint=before), chrome_iso, "chromium", 156
    )
    assert chrome_iso.pinned_fingerprint == before


def _write_properties(tmp_path, props):
    resources = tmp_path / "Camoufox.app" / "Contents" / "Resources"
    macos = tmp_path / "Camoufox.app" / "Contents" / "MacOS"
    resources.mkdir(parents=True)
    macos.mkdir(parents=True)
    (resources / "properties.json").write_text(json.dumps(props), encoding="utf-8")
    exe = macos / "camoufox"
    exe.write_text("", encoding="utf-8")
    return exe


def test_camoufox_config_passes_per_profile_seeds_and_drops_unsupported(tmp_path):
    from camoufox_pm.core.kernels import build_camoufox_config, camoufox_supported_properties

    iso = allocate_isolation(os_choice="macos", kernel_family="firefox", kernel_brand="camoufox")
    payload = compile_session_payload(Profile(name="Seeds"), iso, BUILTIN_POLICY)
    pin = iso.pinned_fingerprint

    # A build that still supports every seed property receives stable per-profile seeds.
    config, unsupported = build_camoufox_config(payload)
    assert config["canvas:seed"] == (int(pin["canvas_seed"][:8], 16) or 1)
    assert config["audio:seed"] == (int(pin["audio_seed"][:8], 16) or 1)
    assert config["webGl:vendor"] == "Apple"
    assert config["webGl:renderer"].endswith(", or similar")
    assert unsupported == []

    other = allocate_isolation(os_choice="macos", kernel_family="firefox", kernel_brand="camoufox")
    other_cfg, _ = build_camoufox_config(
        compile_session_payload(Profile(name="Other"), other, BUILTIN_POLICY)
    )
    assert other_cfg["canvas:seed"] != config["canvas:seed"]

    # Newer builds list canvas:seed as removed: it must be dropped and reported.
    exe = _write_properties(
        tmp_path,
        [
            {"property": "navigator.userAgent", "type": "str"},
            {"property": "audio:seed", "type": "uint"},
            {"property": "canvas:seed", "type": "uint", "removed": "156.0.1-beta.32"},
        ],
    )
    supported = camoufox_supported_properties(exe)
    assert supported == frozenset({"navigator.userAgent", "audio:seed"})
    filtered, unsupported = build_camoufox_config(payload, supported)
    assert "canvas:seed" not in filtered
    assert "canvas:seed" in unsupported
    assert set(filtered) == {"navigator.userAgent", "audio:seed"}

    off = iso.model_copy(update={"canvas_policy": "off", "audio_policy": "off"})
    off_cfg, _ = build_camoufox_config(
        compile_session_payload(Profile(name="Off"), off, BUILTIN_POLICY)
    )
    assert "canvas:seed" not in off_cfg and "audio:seed" not in off_cfg


def test_firefox_user_js_defaults_homepage_when_no_startup_urls(tmp_path):
    iso = allocate_isolation(os_choice="macos", kernel_family="firefox", kernel_brand="camoufox")
    payload = compile_session_payload(Profile(name="Home"), iso, BUILTIN_POLICY)
    payload["startup_urls"] = []
    gecko_dir = tmp_path / "gecko"
    gecko_dir.mkdir()
    _write_firefox_user_js(gecko_dir, payload, BUILTIN_POLICY, proxy_port=None)
    user_js = (gecko_dir / "user.js").read_text("utf-8")
    assert 'user_pref("browser.startup.homepage", "https://www.google.com/");' in user_js
    assert 'user_pref("browser.startup.page", 1);' in user_js
