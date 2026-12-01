"""Prepare the browser launcher's two WebP images from a private Main resource copy."""
import argparse
import os
from pathlib import Path
import struct
import subprocess
import tempfile

from make_resource_samples import decode


def title_members(archive, names):
    """Read only the KCAP directory and the requested members from grp.pak."""
    images = {}
    size = os.fstat(archive.fileno()).st_size
    header = archive.read(16)
    if len(header) != 16 or header[:4] != b'KCAP':
        raise ValueError('Expected a KCAP title archive')
    count = struct.unpack_from('<I', header, 12)[0]
    data_start = 16 + count * 44
    if count > 100_000 or data_start > size:
        raise ValueError('Invalid title archive directory')
    table = archive.read(count * 44)
    for flags, raw_name, offset, length in struct.iter_unpack('<I24s8xII', table):
        name = raw_name.split(b'\0', 1)[0].lower()
        if name not in names:
            continue
        if (name in images or flags > 1 or offset < data_start or offset + length > size
                or not 0 < length <= 8 * 1024 * 1024):
            raise ValueError(f'Invalid title member {name!r}')
        archive.seek(offset)
        data = archive.read(length)
        if flags == 1:
            if len(data) < 8:
                raise ValueError(f'Missing compression header for {name!r}')
            stored, expanded = struct.unpack_from('<II', data)
            if stored not in (length, length - 8) or not 0 < expanded <= 8 * 1024 * 1024:
                raise ValueError(f'Invalid compressed size for {name!r}')
            data = decode(data[8:], expanded, dictionary_fill=32)
        images[name] = data
    if names != images.keys():
        raise ValueError(f'Missing title members: {names - images.keys()}')
    return images


def tga_to_pam(data, width, height, channels):
    """Convert BGR(A) rows to top-down RGB(A) for cwebp; keep the alpha samples intact."""
    if (len(data) < 18 + width * height * channels or data[:3] != b'\x00\x00\x02'
            or struct.unpack_from('<HHB', data, 12) != (width, height, channels * 8)
            or data[17] & 0xd0):
        raise ValueError('Unexpected title TGA layout')
    stride = width * channels
    pixels = bytearray(stride * height)
    for y in range(height):
        row = y if data[17] & 0x20 else height - 1 - y
        source = data[18 + row * stride:18 + (row + 1) * stride]
        rgb = memoryview(pixels)[y * stride:(y + 1) * stride]
        rgb[0::channels] = source[2::channels]
        rgb[1::channels] = source[1::channels]
        rgb[2::channels] = source[0::channels]
        if channels == 4:
            rgb[3::4] = source[3::4]
    mode = 'RGB_ALPHA' if channels == 4 else 'RGB'
    header = f'P7\nWIDTH {width}\nHEIGHT {height}\nDEPTH {channels}\nMAXVAL 255\nTUPLTYPE {mode}\nENDHDR\n'
    return header.encode('ascii') + pixels


def child(directory, name):
    return next((p for p in directory.iterdir() if p.name.casefold() == name), directory / name)


def build(resources, output):
    ic = child(resources, 'ic')
    logo = b't0011.tga' if ic.is_dir() and child(ic, 'script.pak').is_file() else b't0010.tga'
    with child(resources, 'grp.pak').open('rb') as archive:
        images = title_members(archive, {b't0000.tga', logo})

    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp)
        layers = [
            ('title-background.webp', images[b't0000.tga'], 1280, 856, 3, ['-q', '86']),
            ('title-logo.webp', images[logo], 752, 448, 4, ['-lossless', '-exact']),
        ]
        for filename, data, width, height, channels, options in layers:
            subprocess.run(['cwebp', '-quiet', *options, '-o', str(stage / filename), '--', '-'],
                           input=tga_to_pam(data, width, height, channels), check=True)
        for filename, *_ in layers:
            os.replace(stage / filename, output / filename)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--resources', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    try:
        build(args.resources, args.output)
    except (OSError, ValueError, IndexError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'Unable to prepare title artwork: {error}\n')
