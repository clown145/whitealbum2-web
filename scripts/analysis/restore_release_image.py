"""Recover the SHA-bound Main static input from an authorized local r0.2.128 relink archive."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import struct
import zipfile

ROOT = Path(__file__).resolve().parents[2]
RELEASE_ZIP_SHA = 'cd33900ce7b6dcb460280d7896cdb24a5751f0d824087311ef9e292e6f2317eb'
ARCHIVE_SHA = '587c29665eba3dc27ed6fb284a063a7da87413c4fc57763ebf33679ef70a210e'
MEMBER = 'android/archives/libwa2_initial_data.a'


def read_archive(path):
    checksum = hashlib.sha256()
    with path.open('rb') as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b''):
            checksum.update(part)
    digest = checksum.hexdigest()
    if digest == ARCHIVE_SHA:
        return path.read_bytes()
    if digest != RELEASE_ZIP_SHA:
        raise ValueError('Expected the r0.2.128 combined relink ZIP or its matching Android initial-data archive')
    with zipfile.ZipFile(path) as release:
        with zipfile.ZipFile(io.BytesIO(release.read('main/WA2-shared-relink.zip'))) as main:
            archive = main.read(MEMBER)
    if hashlib.sha256(archive).hexdigest() != ARCHIVE_SHA:
        raise ValueError('Unexpected initial-data archive')
    return archive


def image_object(archive):
    if archive[:8] != b'!<arch>\n':
        raise ValueError('Invalid static archive')
    offset = 8
    while offset + 60 <= len(archive):
        header = archive[offset:offset + 60]
        size = int(header[48:58])
        offset += 60
        if header[:16].strip() == b'image.cpp.o/':
            return archive[offset:offset + size]
        offset += size + size % 2
    raise ValueError('Missing image.cpp.o')


def data_sections(obj):
    if obj[:6] != b'\x7fELF\x02\x01' or struct.unpack_from('<H', obj, 18)[0] != 183:
        raise ValueError('Expected a little-endian AArch64 ELF object')
    table, = struct.unpack_from('<Q', obj, 40)
    stride, count, names_index = struct.unpack_from('<HHH', obj, 58)
    sections = [struct.unpack_from('<IIQQQQIIQQ', obj, table + i * stride) for i in range(count)]
    _, _, _, _, offset, size, *_ = sections[names_index]
    names = obj[offset:offset + size]
    result = {}
    for name, _, _, _, offset, size, *_ in sections:
        label = names[name:names.index(0, name)].decode()
        if label.startswith('.rodata._ZN3wa23aot'):
            result[label] = obj[offset:offset + size]
    return result


def restore(path, output):
    arrays = data_sections(image_object(read_archive(path)))
    header = arrays['.rodata._ZN3wa23aotL7headersE']
    pe, = struct.unpack_from('<I', header, 60)
    if header[pe:pe + 4] != b'PE\0\0':
        raise ValueError('Missing image metadata')
    count, = struct.unpack_from('<H', header, pe + 6)
    optional_size, = struct.unpack_from('<H', header, pe + 20)
    table = pe + 24 + optional_size
    image = bytearray(header)
    for i in range(count):
        name, _, _, size, offset = struct.unpack_from('<8sIIII', header, table + i * 40)
        if not size:
            continue
        name = name.rstrip(b'\0').decode().lstrip('.')
        symbol = '17static_code_bytesE' if name == 'text' else f'L{len(name)}{name}E'
        chunk = arrays['.rodata._ZN3wa23aot' + symbol]
        if len(chunk) != size:
            raise ValueError('Unexpected length for section ' + name)
        if len(image) < offset + size:
            image.extend(bytes(offset + size - len(image)))
        image[offset:offset + size] = chunk
    expected = json.loads((ROOT / 'config/wa2.json').read_text())['sha256']
    if hashlib.sha256(image).hexdigest() != expected:
        raise ValueError('Recovered input differs from the Main program profile')
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists() and output.read_bytes() != image:
        raise ValueError('Output already exists with different bytes')
    if not output.exists():
        with output.open('xb') as file:
            file.write(image)
    print(f'{expected}  {output}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('relink', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    restore(args.relink, args.output)
