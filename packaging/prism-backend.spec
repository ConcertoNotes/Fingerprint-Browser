# Ultra-slim PyInstaller spec for Prism Browser Core Sidecar (prism-backend).
#
# Bundles ONLY the headless FastAPI/Mihomo/GeoIP/Isolation sidecar + static WebUI
# (~25 MB compressed), with ZERO camoufox, playwright, fpgen, or pywebview.
#
# Built via:
#   pyinstaller packaging/prism-backend.spec --distpath build --workpath build/pyinstaller --noconfirm --clean
#
# Produces build/prism-backend/prism-backend(.exe) which electron-builder copies
# into resources/backend/.

import os
import sys
import sysconfig
from importlib import import_module
from importlib.metadata import version
from pathlib import Path

from PyInstaller.utils.hooks import collect_submodules, copy_metadata

ROOT = os.path.abspath(os.path.join(SPECPATH, ".."))
sys.path.insert(0, SPECPATH)
from build_version import write_runtime_version_hook

version_hook = Path(ROOT) / "build" / "camoufox_pm_version_hook.py"
build_version = (
    (os.environ.get("PRISM_APP_VERSION") or "").strip().lstrip("v")
    or version("camoufox-profile-manager")
)
write_runtime_version_hook(version_hook, build_version)

datas = []
webui_dir = os.path.join(ROOT, "src", "camoufox_pm", "webui")
if os.path.isdir(webui_dir):
    datas.append((webui_dir, "camoufox_pm/webui"))

module_paths = [os.path.join(ROOT, "src")]
if os.name == "posix" and Path(sys.base_prefix).is_relative_to(Path.home()):
    # A user-installed CPython records its private install directory in the
    # stdlib ABI table. Keep the original values relative to the frozen runtime.
    name = sysconfig._get_sysconfigdata_name()
    module_dir = Path(ROOT) / "build" / "frozen-stdlib"
    module_dir.mkdir(parents=True, exist_ok=True)
    lines = ["import sys", "", "build_time_vars = {"]
    for key, value in import_module(name).build_time_vars.items():
        expression = repr(value)
        if isinstance(value, str) and sys.base_prefix in value:
            expression = " + sys.base_prefix + ".join(repr(part) for part in value.split(sys.base_prefix))
        lines.append(f"    {key!r}: {expression},")
    lines.append("}")
    (module_dir / f"{name}.py").write_text("\n".join(lines) + "\n", encoding="utf-8")
    module_paths.insert(0, str(module_dir))

binaries = []
hiddenimports = collect_submodules("uvicorn")
hiddenimports += collect_submodules("camoufox_pm.core.isolation")
hiddenimports += collect_submodules("camoufox_pm.core.cloud")
hiddenimports += [
    "camoufox_pm.core.bundled_runtime",
    "camoufox_pm.core.geoip",
    "camoufox_pm.core.isolated_terminal",
    "camoufox_pm.core.kernels",
    "maxminddb",
    "zstandard",
]

excludes = [
    "camoufox",
    "playwright",
    "fpgen",
    "webview",
    "pywebview",
    "PyQt6",
    "PySide6",
    "numpy",
    "scipy",
    "pandas",
    "mypy",
    "mypyc",
    "Cython",
    "pytest",
    "_pytest",
    "ruff",
    "pip",
    "setuptools",
    "wheel",
    "tkinter",
    "unittest",
    "pydoc_data",
    "test",
]

a = Analysis(
    [os.path.join(ROOT, "src", "camoufox_pm", "sidecar.py")],
    pathex=module_paths,
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=excludes,
    runtime_hooks=[str(version_hook)],
    noarchive=False,
)

# Analysis collects the entire editable installation record for the call to
# importlib.metadata.version(). Keep only the runtime metadata and the license.
metadata_dir, metadata_dest = copy_metadata("camoufox-profile-manager")[0]
a.datas = [entry for entry in a.datas if Path(entry[0]).parts[0] != metadata_dest]
a.datas.extend([
    (os.path.join(metadata_dest, "METADATA"), os.path.join(metadata_dir, "METADATA"), "DATA"),
    (os.path.join(metadata_dest, "licenses", "LICENSE"), os.path.join(ROOT, "LICENSE"), "DATA"),
])

pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="prism-backend",
    console=True,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    name="prism-backend",
)
