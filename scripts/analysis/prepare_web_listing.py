"""Use a local Ghidra installation to prepare private Main callback and listing records."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[2]
WORK = ROOT / 'build/source-analysis'
TYPED = WORK / 'functions-typed'
LISTING = ROOT / 'build/cached-listing/listing.json'
EXPECTED = '1b94d98ffef4fdf9c8eda70756fc7ed43309a1b9ee4a56ff6a7ab97c4609b1e0'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def prepare_abi():
    table = ROOT / 'port/d3d9_tables.inc'
    wrappers = ROOT / 'port/direct3d_sdl.cpp'
    methods = {name: [dict(name=name, arguments=int(arity))
                      for name, arity in re.findall(r'\{"([^"]+)",(\d+)\}', text)]
               for name, text in re.findall(r'static constexpr Method methods_(\w+)\[\] = \{(.*?)\n\};',
                                            table.read_text(), re.S)}
    imports = [dict(dll=dll, name=name, arguments=int(arity))
               for dll, name, arity in re.findall(r'api\(p,"([^"]+)","([^"]+)",(\d+),', wrappers.read_text())]
    if len(methods['device']) != 119 or len(methods['texture']) != 22:
        raise ValueError('Unexpected D3D interface definition')
    result = dict(methods=methods, imports=imports,
                  source_sha256={p.relative_to(ROOT).as_posix(): digest(p.read_bytes()) for p in (table, wrappers)})
    path = WORK / 'abi-signatures.json'
    path.write_text(json.dumps(result, indent=2) + '\n')
    return path


def normalize_export():
    source = TYPED / '00456650.c'
    original = source.read_bytes()
    if digest(original) == EXPECTED:
        return
    # Ghidra's decompiler uses host newlines; the exporter's own prefix has LF.
    # Accept this conversion only when it reproduces the existing full-file proof.
    prefix, body = original.split(b'\n', 1)
    windows = prefix + b'\n' + body.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
    if digest(windows) != EXPECTED:
        raise ValueError('Decompiler output differs from the recorded source callback')
    raw = TYPED / 'raw-macos-or-linux'
    raw.mkdir(exist_ok=True)
    for name in ('00456650.c', '00456650.json', 'manifest.json'):
        (raw / name).write_bytes((TYPED / name).read_bytes())
    source.write_bytes(windows)
    for name in ('00456650.json', 'manifest.json'):
        path = TYPED / name
        record = json.loads(path.read_text())
        row = record if name == '00456650.json' else record['functions'][0]
        row['c_sha256'] = EXPECTED
        path.write_text(json.dumps(record, indent=2) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--image', required=True, type=Path)
    parser.add_argument('--ghidra', required=True, type=Path, help='Ghidra 12.1.4 installation for this host')
    parser.add_argument('--jdk', required=True, type=Path, help='JDK 21 home')
    args = parser.parse_args()
    image = args.image.resolve()
    sha = json.loads((ROOT / 'config/wa2.json').read_text())['sha256']
    if digest(image.read_bytes()) != sha:
        raise ValueError('Input differs from the selected Main static profile')
    ghidra = args.ghidra.resolve()
    version = (ghidra / 'Ghidra/application.properties').read_text()
    if not re.search(r'^application.version=12\.1\.4$', version, re.M):
        raise ValueError('Ghidra 12.1.4 is required to reproduce this decompilation')
    if not re.search(r'^JAVA_VERSION="21[."]', (args.jdk / 'release').read_text(), re.M):
        raise ValueError('Point --jdk at a JDK 21 installation')
    if os.name != 'nt':
        os.nice(10)
    for path in (TYPED, LISTING.parent, WORK / 'projects', WORK / 'settings', WORK / 'cache', WORK / 'temp'):
        path.mkdir(parents=True, exist_ok=True)
    project = 'wa2-web-246a263b-typed'
    scripts = ROOT / 'scripts/analysis'
    archive = WORK / 'projects' / (project + '.gpr')
    tool = ghidra / 'support' / ('analyzeHeadless.bat' if os.name == 'nt' else 'analyzeHeadless')
    env = {**os.environ, 'JAVA_HOME': str(args.jdk.resolve()), 'GHIDRA_HEADLESS_MAXMEM': '2G',
           'PATH': str(args.jdk.resolve() / 'bin') + os.pathsep + os.environ.get('PATH', ''),
           'GHIDRA_HEADLESS_JAVA_OPTIONS': '-XX:ActiveProcessorCount=1 -XX:+UseSerialGC -Djava.awt.headless=true',
           'JAVA_TOOL_OPTIONS': ' '.join([os.environ.get('JAVA_TOOL_OPTIONS', ''),
               f'"-Dapplication.settingsdir={WORK / "settings"}"', f'"-Dapplication.cachedir={WORK / "cache"}"',
               f'"-Djava.io.tmpdir={WORK / "temp"}"'])}
    flags = (subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS) if os.name == 'nt' else 0

    def run(stage, options):
        command = [tool, WORK / 'projects', project, '-max-cpu', '1', '-scriptPath', scripts, *options]
        if os.name == 'nt':
            command = ['cmd.exe', '/d', '/c', *command]
        with (WORK / ('web-' + stage + '.log')).open('wb') as log:
            subprocess.run([str(x) for x in command], env=env, stdout=log, stderr=subprocess.STDOUT,
                           creationflags=flags, cwd=ROOT, check=True)

    phase = ['-process', image.name, '-noanalysis', '-readOnly'] if archive.exists() else [
        '-import', image, '-analysisTimeoutPerFile', '600', '-preScript', 'PrepareEngineTypes.java', prepare_abi()]
    run_id = uuid.uuid4().hex
    run('typed', [*phase, '-postScript', 'ExportEngineFunctions.java', TYPED, sha, run_id, '0x456650'])
    row = json.loads((TYPED / '00456650.json').read_text())
    manifest = json.loads((TYPED / 'manifest.json').read_text())
    if (not manifest['complete'] or manifest['input_sha256'] != sha or manifest['run_id'] != run_id or
            len(manifest['functions']) != 1 or
            row['address'] != 0x456650 or row['c_sha256'] != digest((TYPED / '00456650.c').read_bytes())):
        raise ValueError('Incomplete callback export')
    normalize_export()
    staged = LISTING.with_suffix('.' + run_id + '.json')
    run('listing', ['-process', image.name, '-noanalysis', '-readOnly', '-postScript', 'ExportCachedListing.java', staged])
    listing = json.loads(staged.read_text())
    if listing['input_sha256'] != sha or not listing['instructions'] or listing['new_analysis_performed']:
        raise ValueError('Invalid cached listing')
    staged.replace(LISTING)
    print(f'{len(listing["functions"])} functions, {len(listing["instructions"])} instructions. Callback SHA-256 {EXPECTED}')


if __name__ == '__main__':
    main()
