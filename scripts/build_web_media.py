"""Build the project's signed FFmpeg release as static wasm32 pthread libraries."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

from build_downloads import digest
from prepare_ffmpeg import prepare_ffmpeg

ROOT = Path(__file__).resolve().parents[1]


def tool(name, directory=None):
    if directory and (directory / name).is_file():
        return str((directory / name).absolute())
    path = shutil.which(name)
    if not path:
        raise SystemExit(f"Missing {name}. Activate the Emscripten SDK and install GNU Make.")
    return str(Path(path).absolute())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--emscripten", type=Path, help="directory containing emcc, emar and emranlib")
    parser.add_argument("--prepare-only", action="store_true", help="download, verify and extract the pinned release")
    args = parser.parse_args()
    if os.name != "posix":
        raise SystemExit("Use a POSIX build shell for the wasm32 dependency (macOS, Linux or WSL).")
    if os.getpriority(os.PRIO_PROCESS, 0) < 10:
        os.setpriority(os.PRIO_PROCESS, 0, 10)
    source, provenance = prepare_ffmpeg()
    print(f"Verified FFmpeg {provenance['ffmpeg_version']}: {provenance['ffmpeg_archive_sha256']}", flush=True)
    if args.prepare_only:
        return

    emcc = tool("emcc", args.emscripten)
    sdk = Path(emcc).resolve().parent
    llvm = sdk.parent / "bin"
    make = tool("gmake") if shutil.which("gmake") else tool("make")
    policy = json.loads((ROOT / "config/media_codecs.json").read_text())
    decoders = policy["video_decoders"] + policy["audio_decoders"] + policy["legacy_wave_decoders"]
    prefix = ROOT / "tools/media-codec/wasm32"
    configuration = [
        str(source / "configure"), f"--prefix={prefix}", "--enable-cross-compile", "--arch=wasm32", "--target-os=none",
        f"--cc={emcc}", f"--cxx={tool('em++', sdk)}", f"--ar={tool('emar', sdk)}",
        f"--ranlib={tool('emranlib', sdk)}", f"--nm={tool('llvm-nm', llvm)}", f"--strip={tool('llvm-strip', llvm)}",
        f"--host-cc={tool('cc')}", "--disable-everything", "--disable-autodetect", "--disable-network",
        "--disable-programs", "--disable-doc", "--disable-debug", "--disable-asm", "--disable-shared",
        "--enable-static", "--enable-pic", "--disable-avdevice", "--disable-avfilter",
        "--enable-pthreads", "--disable-w32threads", "--disable-os2threads", "--extra-ldflags=-pthread -msimd128",
        "--extra-cflags=-O3 -pthread -msimd128 -ffunction-sections -fdata-sections",
        "--extra-cxxflags=-O3 -pthread -msimd128",
        *["--enable-" + lib for lib in policy["libraries"]],
        "--enable-demuxer=" + ",".join(policy["demuxers"]), "--enable-decoder=" + ",".join(decoders),
        "--enable-parser=" + ",".join(policy["parsers"]),
    ]
    version = subprocess.check_output([emcc, "--version"], text=True).splitlines()[0]
    recipe = dict(configuration=configuration, compiler=version, source=provenance)
    key = hashlib.sha256(json.dumps(recipe, sort_keys=True).encode()).hexdigest()
    work = ROOT / "build/media-codec/wasm32" / key[:16]
    work.mkdir(parents=True, exist_ok=True)
    prefix.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, LC_ALL="C", MAKEFLAGS="-j1", EMCC_CORES="1")
    receipt = prefix / ".wa2-verified.json"
    log = work / "build.log"
    stamp = work / ".wa2-configured"
    print(f"Building wasm32 with one job. Log: {log}", flush=True)
    try:
        with log.open("ab") as output:
            def run(command):
                subprocess.run(command, cwd=work, env=env, stdout=output, stderr=subprocess.STDOUT, check=True)
            if not stamp.is_file():
                run(configuration)
                stamp.touch()
            run([make, "-j1", "all"])
            # A partially installed dependency cannot satisfy a new CMake configure.
            receipt.unlink(missing_ok=True)
            run([make, "-j1", "install"])
    except subprocess.CalledProcessError:
        print(f"FFmpeg failed. Inspect {log} and {work / 'ffbuild/config.log'}", flush=True)
        raise
    config = (work / "config.h").read_text().splitlines()
    components = set((work / "config_components.h").read_text().splitlines())
    for feature in ("HAVE_THREADS", "HAVE_PTHREADS"):
        if f"#define {feature} 1" not in config:
            raise ValueError(f"Missing wasm32 FFmpeg feature: {feature}")
    for group, kind in ((decoders, "DECODER"), (policy["demuxers"], "DEMUXER"), (policy["parsers"], "PARSER")):
        for name in group:
            if f"#define CONFIG_{name.upper()}_{kind} 1" not in components:
                raise ValueError(f"Missing configured FFmpeg {kind.lower()}: {name}")
    libraries = {archive.name: digest(archive) for archive in (prefix / "lib").glob("*.a")}
    if set(libraries) != {"lib" + lib + ".a" for lib in policy["libraries"]}:
        raise ValueError("Unexpected set of wasm32 codec archives")
    # With --disable-asm, ARCH_WASM describes optional optimizations and is zero.
    # Check the actual compiler output installed in each archive.
    ar = tool("emar", sdk)
    readobj = tool("llvm-readobj", llvm)
    for name in libraries:
        path = prefix / "lib" / name
        members = subprocess.check_output([ar, "t", path], text=True).splitlines()
        member = next((entry for entry in members if entry.endswith(".o")), None)
        if not member:
            raise ValueError(f"Missing WebAssembly object in {name}")
        obj = subprocess.check_output([ar, "p", path, member])
        header = subprocess.check_output([readobj, "--file-header", "-"], input=obj).decode().splitlines()
        if "Format: WASM" not in header or "Arch: wasm32" not in header or "AddressSize: 32bit" not in header:
            raise ValueError(f"Unexpected object architecture in {name}")
    proof = dict(recipe, target="wasm32", media_policy_sha256=digest(ROOT / "config/media_codecs.json"),
                 libraries=libraries, config_sha256=digest(work / "config.h"))
    temporary = receipt.with_suffix(".tmp")
    temporary.write_text(json.dumps(proof, indent=2) + "\n")
    temporary.replace(receipt)
    print(f"Verified wasm32 media dependency: {prefix}", flush=True)


if __name__ == "__main__":
    main()
