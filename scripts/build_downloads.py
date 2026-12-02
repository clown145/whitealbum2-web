"""Download and verify pinned dependencies used by the host builders."""
import hashlib
import time
import urllib.request


def digest(path, algorithm='sha256'):
    result = hashlib.new(algorithm)
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def download(url, path, size=None, checksum=None, algorithm='sha256'):
    path.parent.mkdir(parents=True, exist_ok=True)
    if (path.is_file() and (size is None or path.stat().st_size == size)
            and (checksum is None or digest(path, algorithm) == checksum)):
        return
    partial = path.with_suffix(path.suffix + '.part')
    received = 0
    last = time.monotonic()
    with urllib.request.urlopen(url, timeout=60) as response, partial.open('wb') as out:
        while chunk := response.read(512 * 1024):
            out.write(chunk)
            received += len(chunk)
            if received > (size if size is not None else 256 * 1024 * 1024):
                raise ValueError('Download exceeds expected size')
            if time.monotonic() - last > 10:
                print(path.name, round(received / 2**20, 1), 'MiB', flush=True)
                last = time.monotonic()
    if size is not None and received != size:
        raise ValueError('Download length mismatch')
    if checksum is not None and digest(partial, algorithm) != checksum:
        raise ValueError('Download checksum mismatch')
    partial.replace(path)
