"""Build immutable browser startup bundles from a verified local resource copy."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import tempfile

ROOT = Path(__file__).resolve().parents[1]
MAX_BUNDLE = 8 * 1024 * 1024
COPY_BLOCK = 256 * 1024


def build(resource_dir, output, profile_file):
    root = resource_dir.resolve(strict=True)
    profile = json.loads(profile_file.read_text(encoding='utf-8'))
    if profile['version'] != 1 or any(not re.fullmatch(r'[0-9a-f]{40}', profile[k])
                                      for k in ('assetRevision', 'manifestRevision')):
        raise ValueError('Invalid startup profile')
    files = []
    ranges = []
    unique = set()
    for entry in profile['files']:
        name = entry['path']
        if (not name or name in unique or name.startswith('/') or '\\' in name or ':' in name
                or any(x in ('', '.', '..') for x in name.split('/'))):
            raise ValueError('Invalid startup resource path')
        unique.add(name)
        src = (root / PurePosixPath(name)).resolve(strict=True)
        if not src.is_relative_to(root) or not src.is_file() or src.stat().st_size != entry['size']:
            raise ValueError('Incorrect resource file or size: ' + name)
        previous = 0
        for start, end, checksum in entry['ranges']:
            length = end - start
            if (not 0 < length <= MAX_BUNDLE or start < previous or end > entry['size']
                    or not re.fullmatch(r'[0-9a-f]{64}', checksum)):
                raise ValueError('Invalid startup range: ' + name)
            previous = end
            ranges.append((len(files), src, start, length, checksum))
        if not re.fullmatch(r'[0-9a-f]{64}', entry['localSha256']):
            raise ValueError('Invalid local object identity: ' + name)
        files.append({k: entry[k] for k in ('path', 'size', 'etag', 'localSha256')})
    if not ranges:
        raise ValueError('Empty startup profile')

    # Balance complete spans across the smallest number of <=8 MiB static
    # files allowed by the profile. Preserve each original span contiguously.
    total = sum(r[3] for r in ranges)
    groups = [[] for _ in range((total + MAX_BUNDLE - 1) // MAX_BUNDLE)]
    sizes = [0] * len(groups)
    for item in sorted(ranges, key=lambda r: (-r[3], r[0], r[2])):
        i = min(range(len(groups)), key=sizes.__getitem__)
        if sizes[i] + item[3] > MAX_BUNDLE:
            i = len(groups)
            groups.append([])
            sizes.append(0)
        groups[i].append(item)
        sizes[i] += item[3]

    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        tmp = Path(tmp)
        bundles = []
        for n, items in enumerate(groups):
            body_hash = hashlib.sha256()
            spans = []
            stage = tmp / str(n)
            with stage.open('wb') as sink:
                for file_index, path, start, length, checksum in items:
                    with path.open('rb') as source:
                        source.seek(start)
                        span_hash = hashlib.sha256()
                        todo = length
                        while todo:
                            chunk = source.read(min(todo, COPY_BLOCK))
                            if not chunk:
                                raise ValueError('Truncated resource: ' + files[file_index]['path'])
                            sink.write(chunk)
                            span_hash.update(chunk)
                            body_hash.update(chunk)
                            todo -= len(chunk)
                        if span_hash.hexdigest() != checksum:
                            raise ValueError('Bytes differ from startup profile: ' + files[file_index]['path'])
                    spans.append([file_index, start, length])
            entry = {'sha256': body_hash.hexdigest(), 'size': sizes[n], 'spans': spans}
            raw_bytes = stage.read_bytes()
            compressed = gzip.compress(raw_bytes, compresslevel=9, mtime=0)
            if len(compressed) + 1024 <= len(raw_bytes):
                (tmp / f'{n}.gz').write_bytes(compressed)
                entry['encoding'] = 'gzip'
                entry['wireSize'] = len(compressed)
            bundles.append(entry)
        index = {k: profile[k] for k in ('version', 'manifestRevision', 'assetRevision')}
        index.update(files=files, bundles=bundles)
        encoded = (json.dumps(index, ensure_ascii=False, separators=(',', ':'))+'\n').encode('utf-8')
        (tmp / 'index.json').write_bytes(encoded)
        # Validate every range before touching the public index. A failed or
        # concurrent run never exposes an index pointing at partial objects.
        for n, chunk in enumerate(bundles):
            if chunk.get('encoding') == 'gzip':
                os.replace(tmp / f'{n}.gz', output / (chunk['sha256'] + '.bin.gz'))
            else:
                os.replace(tmp / str(n), output / (chunk['sha256'] + '.bin'))
        os.replace(tmp / 'index.json', output / 'index.json')
    return len(bundles), total, hashlib.sha256(encoded).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--resources', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--profile', type=Path, default=ROOT/'config/web_startup_ranges.json')
    args = parser.parse_args()
    try:
        count, size, digest = build(args.resources, args.output, args.profile)
    except (ValueError, OSError, KeyError, TypeError) as error:
        parser.exit(1, f'Unable to package startup resources: {error}\n')
    print(f'{count} bundles, {size} bytes, startup/index.json SHA-256 {digest}')


if __name__ == '__main__':
    main()
