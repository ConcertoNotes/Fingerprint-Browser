"""Unit tests for local auto-versioning and dist update source registration in scripts/build_desktop.py."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

BUILD_DESKTOP_PATH = Path(__file__).resolve().parents[2] / "scripts" / "build_desktop.py"
SPEC = importlib.util.spec_from_file_location("build_desktop", BUILD_DESKTOP_PATH)
assert SPEC and SPEC.loader
build_desktop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(build_desktop)


def test_resolve_local_auto_version_picks_highest_matching_minor_plus_one(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    (dist_dir / "prism-update-darwin-arm64.json").write_text(
        json.dumps({"version": "0.6.4"}), encoding="utf-8"
    )
    user_data = tmp_path / "userdata"
    user_data.mkdir()
    (user_data / "app-version.json").write_text(json.dumps({"version": "0.6.3"}), encoding="utf-8")

    assert (
        build_desktop.resolve_local_auto_version(
            base_version="0.6.0",
            dist_dir=dist_dir,
            user_data_dir=user_data,
            installed_version="0.6.5",
        )
        == "0.6.6"
    )


def test_resolve_local_auto_version_ignores_other_minor_lines(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    (dist_dir / "prism-update-darwin-arm64.json").write_text(
        json.dumps({"version": "0.7.9"}), encoding="utf-8"
    )
    assert (
        build_desktop.resolve_local_auto_version(
            base_version="0.6.0",
            dist_dir=dist_dir,
            user_data_dir=tmp_path / "missing",
            installed_version="",
        )
        == "0.6.1"
    )


def test_register_local_update_source_and_atomic_manifest(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    dmg = dist_dir / "prism-browser-macos-arm64.dmg"
    dmg.write_bytes(b"dmg-payload")

    written = build_desktop.write_update_manifests(
        [dmg], "0.6.4", released_at="2026-11-28T03:00:00Z"
    )
    assert len(written) == 1
    manifest = json.loads(written[0].read_text(encoding="utf-8"))
    assert manifest["version"] == "0.6.4"
    assert manifest["file"] == "prism-browser-macos-arm64.dmg"
    assert manifest["size"] == len(b"dmg-payload")

    user_data = tmp_path / "userdata"
    marker = build_desktop.register_local_update_source(dist_dir, user_data_dir=user_data)
    saved = json.loads(marker.read_text(encoding="utf-8"))
    feed = Path(saved["dist_dir"])
    assert feed.is_relative_to(user_data / "local-builds")
    assert (feed / dmg.name).read_bytes() == b"dmg-payload"
    assert json.loads((feed / written[0].name).read_text()) == manifest
    assert "updated_at" in saved

    # Updates remain readable after the Desktop project is moved or removed.
    dmg.unlink()
    assert (feed / manifest["file"]).read_bytes() == b"dmg-payload"


def test_local_feed_keeps_prior_version_and_publishes_only_verified_installers(tmp_path):
    dist = tmp_path / "Desktop" / "dist"
    dist.mkdir(parents=True)
    installer = dist / "prism-browser-macos-arm64.dmg"
    installer.write_bytes(b"first build")
    user_data = tmp_path / "Application Support" / "Prism"
    build_desktop.write_update_manifests([installer], "0.6.12")
    marker = build_desktop.register_local_update_source(dist, user_data)
    first_marker = marker.read_bytes()
    first_feed = Path(json.loads(first_marker)["dist_dir"])

    installer.write_bytes(b"second build")
    build_desktop.write_update_manifests([installer], "0.6.13")
    installer.write_bytes(b"broken build")
    with pytest.raises(ValueError, match="does not match"):
        build_desktop.register_local_update_source(dist, user_data)
    assert marker.read_bytes() == first_marker
    assert (first_feed / installer.name).read_bytes() == b"first build"

    installer.write_bytes(b"second build")
    build_desktop.register_local_update_source(dist, user_data)
    next_feed = Path(json.loads(marker.read_text())["dist_dir"])
    assert next_feed != first_feed
    assert (next_feed / installer.name).read_bytes() == b"second build"
    assert (first_feed / installer.name).read_bytes() == b"first build"
