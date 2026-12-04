"""Clones retain browser data without carrying process-local runtime artifacts."""

from pathlib import Path

import pytest

from camoufox_pm.core.leases import ProfileLocked


def symlink(link: Path, target: Path) -> None:
    try:
        link.symlink_to(target, target_is_directory=target.is_dir())
    except OSError:
        pytest.skip("Creating symlinks requires platform privileges")


@pytest.mark.parametrize(
    ("browser_dir", "runtime_names"),
    [
        (".", ("lock", ".parentlock", "parent.lock")),
        ("gecko-profile", ("lock", ".parentlock", "parent.lock")),
        (
            "chromium-external",
            (
                "SingletonLock",
                "SingletonSocket",
                "SingletonCookie",
                "RunningChromeVersion",
                "DevToolsActivePort",
            ),
        ),
    ],
)
@pytest.mark.parametrize("artifact_type", ["dangling_link", "directory_link", "file"])
async def test_clone_excludes_only_runtime_artifacts(
    profile_manager, tmp_path, browser_dir, runtime_names, artifact_type
):
    source = await profile_manager.create_profile(name="used browser")
    source_dir = Path(source.get_storage_path(str(profile_manager.profiles_dir)))
    browser = source_dir / browser_dir
    browser.mkdir(exist_ok=True)
    (browser / "cookies.sqlite").write_bytes(b"browser cookies")
    nested = browser / "storage" / "site"
    nested.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "private.txt").write_bytes(b"outside data")
    for name in runtime_names:
        artifact = browser / name
        if artifact_type == "file":
            artifact.write_bytes(b"stale runtime state")
        else:
            target = outside if artifact_type == "directory_link" else tmp_path / "missing"
            symlink(artifact, target)
        # A site/extension asset with the same name must still be copied.
        (nested / name).write_bytes(b"site data")

    clone = await profile_manager.clone_profile(source.id, "copy")

    assert clone is not None
    clone_dir = Path(clone.get_storage_path(str(profile_manager.profiles_dir)))
    assert (clone_dir / browser_dir / "cookies.sqlite").read_bytes() == b"browser cookies"
    for name in runtime_names:
        copied = clone_dir / browser_dir / name
        assert not copied.exists() and not copied.is_symlink()
        assert (clone_dir / browser_dir / "storage" / "site" / name).read_bytes() == b"site data"
        original = browser / name
        if artifact_type == "file":
            assert original.read_bytes() == b"stale runtime state"
        else:
            assert original.is_symlink()
    assert not any(path.is_symlink() for path in clone_dir.rglob("*"))
    assert (outside / "private.txt").read_bytes() == b"outside data"
    assert await profile_manager.storage.get_lease(source.id) == (None, None)


@pytest.mark.parametrize(
    "relative_link",
    [
        "outside",
        "gecko-profile",
        "chromium-external",
        "storage/lock",
        "gecko-profile/storage/lock",
        "chromium-external/Default/SingletonLock",
        ".cpm-addons/snapshot/RunningChromeVersion",
    ],
)
async def test_clone_rejects_other_links_and_removes_incomplete_copy(
    profile_manager, tmp_path, relative_link
):
    source = await profile_manager.create_profile(name="source")
    source_dir = Path(source.get_storage_path(str(profile_manager.profiles_dir)))
    (source_dir / "cookies.sqlite").write_bytes(b"browser cookies")
    target = tmp_path / "private.txt"
    target.write_bytes(b"outside data")
    link = source_dir / relative_link
    link.parent.mkdir(parents=True, exist_ok=True)
    symlink(link, target)
    directories_before = set(profile_manager.profiles_dir.iterdir())

    with pytest.raises(ValueError, match="symbolic link"):
        await profile_manager.clone_profile(source.id, "unsafe copy")

    assert set(profile_manager.profiles_dir.iterdir()) == directories_before
    assert [profile.id for profile in await profile_manager.list_profiles()] == [source.id]
    assert link.is_symlink()
    assert target.read_bytes() == b"outside data"
    assert await profile_manager.storage.get_lease(source.id) == (None, None)


async def test_clone_still_requires_the_source_browser_to_be_closed(profile_manager):
    source = await profile_manager.create_profile(name="running browser")
    await profile_manager.storage.acquire_lease(source.id, "other-host:999:test", 120)
    directories_before = set(profile_manager.profiles_dir.iterdir())

    with pytest.raises(ProfileLocked):
        await profile_manager.clone_profile(source.id, "copy")

    assert set(profile_manager.profiles_dir.iterdir()) == directories_before
    assert [profile.id for profile in await profile_manager.list_profiles()] == [source.id]
