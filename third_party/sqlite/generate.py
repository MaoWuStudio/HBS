# SPDX-License-Identifier: MPL-2.0
"""Regenerate the source-only archive on Linux/WSL from a verified SQLite release."""

import ast
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
WRAPPER = HERE.parents[1] / "node_modules/better-sqlite3"
SOURCE_SHA3 = "1f452f4ec87773effe57e6cb21a437383b90837d4ad68873de3cecca3c193f0f"


def main(source):
    if hashlib.sha3_256(source.read_bytes()).hexdigest() != SOURCE_SHA3:
        raise ValueError("Expected the official sqlite-src-3550000.zip")
    if json.loads((WRAPPER / "package.json").read_text())["version"] != "13.2.0":
        raise ValueError("Recheck the SQLite build settings for this better-sqlite3 version")
    defines = ast.literal_eval((WRAPPER / "deps/defines.gypi").read_text())["defines"]
    options = " ".join("-D" + flag for flag in defines)
    target = HERE / "sqlite-3.55.0.zip"
    with tempfile.TemporaryDirectory() as work:
        subprocess.run(["unzip", "-q", source.resolve()], cwd=work, check=True)
        root = Path(work) / "sqlite-src-3550000"
        subprocess.run(["sh", "configure", "--disable-tcl"], cwd=root, check=True)
        # Generate the parser with the same flags as the native add-on.
        subprocess.run(["make", "OPTIONS=" + options, "sqlite3.c"], cwd=root, check=True)
        with zipfile.ZipFile(target, "w") as archive:
            for name in ("sqlite3.c", "sqlite3.h", "sqlite3ext.h"):
                entry = zipfile.ZipInfo(name, date_time=(2026, 12, 7, 0, 0, 0))
                archive.writestr(entry, (root / name).read_bytes(), zipfile.ZIP_DEFLATED, 9)
    print(hashlib.sha256(target.read_bytes()).hexdigest(), target.name)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
