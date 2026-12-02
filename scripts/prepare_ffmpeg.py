"""Prepare the same signed FFmpeg source release for every host."""
import json
from pathlib import Path
import tarfile

from build_downloads import digest, download
from verify_ffmpeg_release import verify

ROOT = Path(__file__).resolve().parents[1]


def prepare_ffmpeg():
    cache = ROOT / 'tools/downloads'
    cache.mkdir(parents=True, exist_ok=True)
    base = 'https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz'
    archive = cache / 'ffmpeg-9.0.2.tar.xz'
    signature = cache / 'ffmpeg-9.0.2.tar.xz.asc'
    signer = cache / 'ffmpeg-devel.asc'
    download(base, archive)
    download(base + '.asc', signature)
    download('https://ffmpeg.org/ffmpeg-devel.asc', signer)
    fingerprint = verify(archive, signer.read_bytes(), signature.read_bytes())
    destination = ROOT / 'tools/ffmpeg-9.0.2'
    stamp = destination / '.wa2-source.json'
    archive_hash = digest(archive)
    provenance = dict(url=base, sha256=archive_hash, signer_fingerprint=fingerprint)
    if not stamp.is_file():
        with tarfile.open(archive) as source:
            source.extractall(ROOT / 'tools', filter='data')
        if not (destination / 'configure').is_file():
            raise ValueError('FFmpeg configure script is missing')
        stamp.write_text(json.dumps(provenance, indent=2) + '\n')
    elif json.loads(stamp.read_text()) != provenance or not (destination / 'configure').is_file():
        raise ValueError('Cached FFmpeg source does not match the verified release')
    return destination, dict(
        ffmpeg_version='9.0.2', ffmpeg_official_url=base, ffmpeg_archive_sha256=archive_hash,
        detached_signature_verified=True, signer_fingerprint=fingerprint,
    )
