#!/usr/bin/env python3
"""Write a stable inventory of third-party crates in the Cargo workspace."""

import csv
import json
import os
from pathlib import Path
import subprocess
import sys


def main():
    core = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    cargo_bin = Path(env.get("CARGO_HOME") or Path.home() / ".cargo") / "bin"
    env["PATH"] = os.pathsep.join((env["PATH"], str(cargo_bin)))
    if not (core / "Cargo.lock").is_file():
        sys.exit("The Rust license inventory requires core/Cargo.lock.")
    command = ["cargo", "metadata", "--locked", "--format-version", "1", "--all-features"]
    try:
        metadata = json.loads(subprocess.check_output(command, cwd=core, env=env))
    except FileNotFoundError:
        sys.exit("Cargo is required to generate the Rust license inventory.")
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)

    workspace = set(metadata["workspace_members"])
    rows = []
    for package in metadata["packages"]:
        if package["id"] in workspace:
            continue
        license_file = package["license_file"]
        if license_file:
            package_dir = Path(package["manifest_path"]).parent
            license_file = Path(os.path.relpath(package_dir / license_file, package_dir)).as_posix()
        rows.append((
            package["name"],
            package["version"],
            package["source"] or "path",
            package["license"] or "",
            license_file or "-",
        ))

    # Write UTF-8 with LF on every host, independently of terminal settings.
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    report = csv.writer(sys.stdout, delimiter="\t", lineterminator="\n")
    report.writerow(("crate", "version", "source", "license", "license-file"))
    report.writerows(sorted(rows))


if __name__ == "__main__":
    main()
