"""Browser runtime API safety: explicit installs and API key protection."""

import os
from unittest.mock import Mock

import pytest

from camoufox_pm.api.routes import runtime
from camoufox_pm.config import get_settings
from camoufox_pm.core.browser_install import BrowserStatus


@pytest.fixture(autouse=True)
def isolate_auth(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("CPM_API_KEY", raising=False)
    monkeypatch.delenv("CPM_SECRET_KEY", raising=False)
    monkeypatch.delenv("CPM_EMBEDDED_CHROMIUM_VERSION", raising=False)
    monkeypatch.setattr("camoufox_pm.core.kernels._discover_camoufox_kernels", lambda: [])
    monkeypatch.setattr("camoufox_pm.core.kernels._discover_system_browsers", lambda: [])
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.mark.parametrize("prefix", ["/api/v1", "/api"])
async def test_readiness_get_never_starts_installation(client, monkeypatch, prefix):
    installer = Mock()
    installer.status.return_value = BrowserStatus(
        installed=False, state="idle", message="Not installed"
    )
    monkeypatch.setattr(runtime, "browser_installer", installer)
    response = await client.get(f"{prefix}/system/browser")
    assert response.status_code == 200
    assert response.json()["data"]["installed"] is False
    assert response.json()["data"]["state"] == "idle"
    installer.start.assert_not_called()


async def test_default_browser_status_reports_embedded_chromium_ready(client):
    response = await client.get("/api/v1/system/browser")
    assert response.status_code == 200
    data = response.json()["data"]
    assert data["installed"] is True
    assert data["state"] == "ready"
    assert data["version"] == "embedded-chromium"


async def test_explicit_post_starts_download_and_returns_pollable_progress(client, monkeypatch):
    installer = Mock()
    installer.start.return_value = BrowserStatus(
        installed=False, state="downloading", progress=42, message="Downloading"
    )
    monkeypatch.setattr(runtime, "browser_installer", installer)
    response = await client.post("/api/v1/system/browser/install")
    assert response.status_code == 200
    assert response.json()["data"]["state"] == "downloading"
    assert response.json()["data"]["progress"] == 42
    installer.start.assert_called_once_with()


async def test_runtime_routes_use_existing_api_auth_guard(client, monkeypatch):
    monkeypatch.setenv("CPM_API_KEY", "test-runtime-key")
    get_settings.cache_clear()
    installer = Mock()
    monkeypatch.setattr(runtime, "browser_installer", installer)
    for path, method in [
        ("/system/browser", "GET"),
        ("/system/browser/install", "POST"),
        ("/system/kernels", "GET"),
        ("/system/kernels/default", "POST"),
    ]:
        response = await client.request(method, f"/api/v1{path}")
        assert response.status_code == 401
    installer.start.assert_not_called()
    installer.status.assert_not_called()


async def test_kernel_catalog_reports_real_chromium_versions_only(client, monkeypatch, tmp_path):
    unknown = await client.get("/api/v1/system/kernels")
    data = unknown.json()["data"]
    assert data["supported_chrome_majors"] == []
    embedded = next(k for k in data["kernels"] if k["id"] == "embedded-chromium")
    assert embedded["version"] == "unknown"
    assert embedded["major"] is None
    assert embedded["supported_versions"] == []

    monkeypatch.setenv("CPM_EMBEDDED_CHROMIUM_VERSION", "134.0.6998.205")
    fake_bin = tmp_path / "native-chrome"
    fake_bin.write_text("not executed", encoding="utf-8")
    fake_bin.chmod(0o700)
    monkeypatch.setattr(
        "camoufox_pm.core.kernels.probe_native_chromium_version", lambda _path: "140.0.7339.1"
    )
    created = await client.post(
        "/api/v1/system/kernels/custom",
        json={
            "name": "Native Chrome 140",
            "family": "chromium",
            "brand": "chrome",
            "executable_path": str(fake_bin),
            "version": "140.0.7339.1",
        },
    )
    assert created.status_code == 200
    assert created.json()["data"]["supported_versions"] == [140]
    known = await client.get("/api/v1/system/kernels")
    data = known.json()["data"]
    assert data["supported_chrome_majors"] == [140, 134]
    embedded = next(k for k in data["kernels"] if k["id"] == "embedded-chromium")
    assert embedded["version"] == "134.0.6998.205"
    assert embedded["major"] == 134
    assert embedded["supported_versions"] == [134]

    fake_bin.chmod(0o600)
    if os.name != "nt":
        unavailable = await client.get("/api/v1/system/kernels")
        assert unavailable.json()["data"]["supported_chrome_majors"] == [134]


async def test_kernel_management_routes_list_register_default_and_delete(client, tmp_path):
    res = await client.get("/api/v1/system/kernels")
    assert res.status_code == 200
    body = res.json()["data"]
    assert any(k["id"] == "embedded-chromium" and k["available"] for k in body["kernels"])

    fake_bin = tmp_path / "custom-firefox"
    fake_bin.write_text("#!/bin/sh\necho ok\n")
    fake_bin.chmod(0o755)

    created = await client.post(
        "/api/v1/system/kernels/custom",
        json={
            "name": "Custom Firefox 135",
            "family": "firefox",
            "brand": "firefox",
            "executable_path": str(fake_bin),
            "version": "135",
        },
    )
    assert created.status_code == 200
    custom_id = created.json()["data"]["id"]
    assert created.json()["data"]["available"] is True

    set_def = await client.post(
        "/api/v1/system/kernels/default",
        json={"kernel_id": custom_id},
    )
    assert set_def.status_code == 200
    assert set_def.json()["data"]["id"] == custom_id

    deleted = await client.delete(f"/api/v1/system/kernels/custom/{custom_id}")
    assert deleted.status_code == 200
    listed_after = await client.get("/api/v1/system/kernels")
    assert all(k["id"] != custom_id for k in listed_after.json()["data"]["kernels"])
