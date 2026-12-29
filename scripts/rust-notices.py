#!/usr/bin/env python3
"""Generate the bundled Cargo notices from the locked runtime dependency trees."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
TEXTS = ROOT / "licenses" / "rust"
TARGETS = (
    "aarch64-apple-darwin", "x86_64-apple-darwin",
    "aarch64-pc-windows-msvc", "x86_64-pc-windows-msvc",
    "aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu",
)
MOBILE_TARGETS = ("aarch64-apple-ios", "aarch64-apple-ios-sim")
ANDROID_TARGETS = ("aarch64-linux-android", "x86_64-linux-android")
WATCH_TARGETS = (
    "aarch64-apple-watchos", "arm64_32-apple-watchos", "aarch64-apple-watchos-sim",
)
LEGAL = re.compile(r"^(licen[cs]e|copying|notice|patents|authors|unlicense)([-._].*)?$", re.I)
CRATE = re.compile(r"^([\w-]+) v(\S+)")


def workspace_report(project):
    workspace = ROOT / ("core" if project == "server" else project)
    cargo = os.environ.get("CARGO") or shutil.which("cargo") or str(Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")) / "bin" / "cargo")

    def run(*args):
        return subprocess.check_output([cargo, *args, "--locked"], cwd=workspace, encoding="utf-8")

    cargo_metadata = json.loads(run("metadata", "--format-version", "1", "--all-features"))
    workspace_crates = set(cargo_metadata["workspace_members"])

    selected = set()
    targets = [*TARGETS]
    package = []
    if project == "core":
        targets.extend((*MOBILE_TARGETS, *WATCH_TARGETS, *ANDROID_TARGETS))
        package = ["-p", "neo-ffi"]
    elif project == "server":
        package = ["-p", "neo-server"]
    for target in targets:
        options = ["--no-default-features"] if target in WATCH_TARGETS else []
        target_package = ["-p", "neo-android"] if target in ANDROID_TARGETS else package
        tree = run("tree", *options, *target_package, "--target", target, "-e", "normal", "--prefix", "none", "--format", "{p}")
        for line in tree.splitlines():
            if match := CRATE.match(line):
                selected.add(match.groups())

    fallbacks = {}
    for line in (TEXTS / "fallbacks.tsv").read_text(encoding="utf-8").splitlines():
        key, *files = line.split("\t")
        fallbacks[key] = [TEXTS / file for file in files]

    sections = {}
    lock_sha = hashlib.sha256((workspace / "Cargo.lock").read_bytes()).hexdigest()
    lines = [
        f"Mumble Neo third-party Rust notices ({project})",
        f"Cargo.lock SHA-256: {lock_sha}",
        "",
        "This report covers normal Cargo dependencies across the package's supported targets.",
        "Some targets use only a subset of this list. Each crate's declared license and",
        "the source release used in the build are listed below.",
        "",
        (ROOT / "LICENSE").read_text(encoding="utf-8").rstrip(),
        "",
        "Rust standard library (MIT OR Apache-2.0)",
        "https://github.com/rust-lang/rust/tree/master/library",
        "",
        (TEXTS / "rust-stdlib-LICENSE-MIT").read_text(encoding="utf-8").rstrip(),
        "",
        (TEXTS / "rust-stdlib-LICENSE-APACHE").read_text(encoding="utf-8").rstrip(),
        "",
        "Crates and license files",
        "========================",
    ]
    crates = sorted(cargo_metadata["packages"], key=lambda item: (item["name"], item["version"]))
    for crate in crates:
        name, version = crate["name"], crate["version"]
        if crate["id"] in workspace_crates or (name, version) not in selected:
            continue
        package_dir = Path(crate["manifest_path"]).parent
        files = [file for file in package_dir.iterdir() if file.is_file() and LEGAL.fullmatch(file.name)]
        if name == "opusic-sys":
            files.append(package_dir / "opus" / "COPYING")
        if (name, version) == ("cesu8", "1.1.0"):
            files.append(package_dir / "COPYRIGHT-RUST.txt")
        if crate["license_file"]:
            files.append(package_dir / crate["license_file"])
        files.extend(fallbacks.get(f"{name}/{version}", []))
        if not files or not (crate["license"] or crate["license_file"]):
            sys.exit(f"{name} {version}: add an upstream license in licenses/rust/fallbacks.tsv")

        lines.append("")
        lines.append(f"{name} {version} ({crate['license'] or 'see license file'})")
        if crate["source"]:
            lines.append(f"  https://crates.io/crates/{name}/{version}")
        else:
            lines.append(f"  Repository copy at {package_dir.relative_to(ROOT).as_posix()}")
        if crate["repository"]:
            vcs_file = package_dir / ".cargo_vcs_info.json"
            vcs = json.loads(vcs_file.read_text()) if vcs_file.is_file() else {}
            commit = vcs.get("git", {}).get("sha1")
            repository = crate["repository"]
            lines.append(f"  {repository.removesuffix('.git')}/tree/{commit}" if commit else f"  {repository}")
        for file in sorted(set(files), key=lambda item: item.name):
            text = file.read_text(encoding="utf-8", errors="replace").rstrip()
            digest = hashlib.sha256(text.encode()).hexdigest()[:16]
            sections[digest] = text
            lines.append(f"  {file.name}: {digest}")
    for digest, text in sections.items():
        lines.extend(("", f"---- {digest} ----", "", text))
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", choices=("core", "desktop-tauri", "server"))
    parser.add_argument("--check", action="store_true")
    options = parser.parse_args()
    path = ROOT / "licenses" / options.project / "RUST_NOTICES.txt"
    body = workspace_report(options.project)
    if options.check:
        if not path.is_file() or path.read_text(encoding="utf-8") != body:
            sys.exit(f"{path.relative_to(ROOT)} is stale. Run python3 scripts/rust-notices.py {options.project}")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="\n") as output:
            output.write(body)


if __name__ == "__main__":
    main()
