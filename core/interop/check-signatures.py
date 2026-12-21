#!/usr/bin/env python3
"""Compare the cbindgen header against the types and declarations C callers use."""

import json
import re
import subprocess
import sys


def canonical_type(declaration):
    value = declaration["type"]["qualType"]
    return re.sub(r"\bstruct\s+|\s+", "", value)


def declarations(clang, header):
    ast = json.loads(
        subprocess.check_output(
            [clang, "-x", "c", "-std=c11", "-fsyntax-only", "-Xclang", "-ast-dump=json", header],
            text=True,
        )
    )
    result = {}
    for node in ast["inner"]:
        name = node.get("name", "")
        if not name.startswith("neo_"):
            continue
        kind = node["kind"]
        if kind in ("FunctionDecl", "TypedefDecl"):
            result[(kind, name)] = canonical_type(node)
        elif kind == "RecordDecl" and node.get("completeDefinition"):
            result[(kind, name)] = [
                (field["name"], canonical_type(field))
                for field in node["inner"]
                if field["kind"] == "FieldDecl"
            ]
    if not result:
        raise RuntimeError(f"No libneo declarations found in {header}")
    return result


def main():
    clang, canonical, generated = sys.argv[1:]
    expected = declarations(clang, canonical)
    actual = declarations(clang, generated)
    mismatches = []
    for key in sorted(expected.keys() | actual.keys()):
        if expected.get(key) != actual.get(key):
            mismatches.append(f"{key}: C={expected.get(key)!r}, Rust={actual.get(key)!r}")
    if mismatches:
        raise SystemExit("\n".join(mismatches))
    print("libneo: generated Rust declarations match the C header")


if __name__ == "__main__":
    main()
