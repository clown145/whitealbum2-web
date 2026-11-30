"""Recover the complete shared Windows NLS tables from an official Main relink kit."""
import argparse
import json
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

from capture_nls_snapshot import write_snapshot
from prepare_android_toolchain import digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="android/archives/libwa2_function_process.a")
    parser.add_argument("manifest", type=Path, help="Main relink manifest.json")
    parser.add_argument("--llvm-dir", type=Path, help="directory containing llvm-ar and llvm-objcopy")
    args = parser.parse_args()
    entry = "android/archives/libwa2_function_process.a"
    manifest = json.loads(args.manifest.read_text())
    archive_hash = digest(args.archive)
    if (manifest.get("schema") != "wa2.shared-relink.v1" or
            manifest["materials"].get(entry) != {"sha256": archive_hash, "bytes": args.archive.stat().st_size}):
        raise ValueError("Archive differs from the supplied Main release manifest")
    def tool(name):
        result = str(args.llvm_dir / name) if args.llvm_dir else shutil.which(name)
        if not result:
            raise ValueError(f"{name} is required")
        return result

    with tempfile.TemporaryDirectory(prefix="wa2-nls-") as folder:
        temp = Path(folder)
        obj = temp / "codepage.cpp.o"
        with obj.open("wb") as out:
            subprocess.run([tool("llvm-ar"), "p", args.archive, obj.name], stdout=out, check=True)
        sections = {"ranges": ("13scalar_ranges", "<5H"), "lower": ("12scalar_lower", "<2H"),
                    "upper": ("12scalar_upper", "<2H")}
        command = [tool("llvm-objcopy")]
        for name, (symbol, _) in sections.items():
            command.append(f"--dump-section=.rodata._ZN3wa28platform6compat{symbol}E={temp / name}")
        subprocess.run([*command, obj, temp / "unused.o"], check=True)
        tables = {name: list(struct.iter_unpack(fmt, (temp / name).read_bytes()))
                  for name, (_, fmt) in sections.items()}
    next_scalar = 0
    for first, last, *_ in tables["ranges"]:
        if first != next_scalar or last < first:
            raise ValueError("Incomplete or overlapping NLS character ranges")
        next_scalar = last + 1
    if next_scalar != 65536:
        raise ValueError("NLS table does not cover the entire BMP")
    cases = {name: tables[name] for name in ("lower", "upper")}
    for rows in cases.values():
        if not rows or [a for a, _ in rows] != sorted({a for a, _ in rows}) or any(a == b for a, b in rows):
            raise ValueError("Invalid NLS case mappings")
    write_snapshot(tables["ranges"], cases, {"relink_archive_sha256": archive_hash,
                                             "relink_manifest_sha256": digest(args.manifest)})


if __name__ == "__main__":
    main()
