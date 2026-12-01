"""Small in-memory title layers and an authored KCAP directory; no original game inputs."""
from pathlib import Path
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from build_web_title_art import tga_to_pam, title_members


class TitleArtTests(unittest.TestCase):
    def test_packed_and_raw_members(self):
        raw = b'base'
        # KCAP dictionary starts with spaces. The reference token at offset zero expands three.
        packed = struct.pack('<II', 12, 4) + bytes([2, 0, 0, ord('!')])
        start = 16 + 2 * 44
        rows = (struct.pack('<I24s8xII', 0, b'T0000.tga', start, len(raw))
                + struct.pack('<I24s8xII', 1, b'T0011.tga', start + len(raw), len(packed)))
        with tempfile.TemporaryFile() as archive:
            archive.write(struct.pack('<4s8xI', b'KCAP', 2) + rows + raw + packed)
            archive.seek(0)
            names = {b't0000.tga', b't0011.tga'}
            self.assertEqual(title_members(archive, names), {b't0000.tga': raw, b't0011.tga': b'   !'})
            archive.seek(0)
            with self.assertRaisesRegex(ValueError, 'Missing title members'):
                title_members(archive, {b't0010.tga'})
            archive.truncate(start + len(raw) + 1)
            archive.seek(0)
            with self.assertRaisesRegex(ValueError, 'Invalid title member'):
                title_members(archive, names)

    def test_tga_orientation_and_alpha(self):
        header = bytearray(18)
        header[2] = 2
        struct.pack_into('<HHBB', header, 12, 1, 2, 32, 8)
        bottom = b'\x07\x06\x05\x08'
        top = b'\x03\x02\x01\x04'
        result = tga_to_pam(header + bottom + top, 1, 2, 4)
        self.assertEqual(result.split(b'ENDHDR\n')[1], bytes(range(1, 9)))
        header[17] |= 32
        self.assertEqual(tga_to_pam(header + top + bottom, 1, 2, 4), result)
        with self.assertRaisesRegex(ValueError, 'Unexpected title TGA layout'):
            tga_to_pam(header + top, 1, 2, 4)


if __name__ == '__main__':
    unittest.main()
