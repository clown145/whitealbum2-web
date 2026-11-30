import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// This object exists only as a byte function. Its last byte differs from the
// byte at the same truncated 32-bit address, and no whole object is allocated.
const fourGiB = 2 ** 32;
const size = fourGiB + 17;
const path = 'IC/high-offset.pak';
const etag = '"synthetic-high-offset-v1"';
const byteAt = position => (position % 251 + 97 * Math.floor(position / fourGiB)) % 256;

export async function checkLargeFd(page) {
    const origin = new URL(page.url()).origin;
    const ranges = [];
    let invalidRequests = 0;
    const server = createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Range');
        res.setHeader('Access-Control-Expose-Headers', 'ETag, Content-Range, Content-Encoding');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
        if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
        if (req.url === '/manifest.json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ version: 1, files: [{ path, size, etag, url: './' + path }] }));
        }
        if (req.url !== '/' + path) { res.writeHead(404); return res.end(); }
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        const start = match ? Number(match[1]) : -1, end = match ? Number(match[2]) + 1 : -1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
            end <= start || end > size || end - start > 256 * 1024) {
            invalidRequests++;
            res.writeHead(416, { 'Content-Range': 'bytes */' + size });
            return res.end();
        }
        const bytes = Buffer.allocUnsafe(end - start);
        for (let i = 0; i < bytes.length; i++) bytes[i] = byteAt(start + i);
        ranges.push({ start, end });
        res.writeHead(206, {
            'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
            'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + size, 'ETag': etag,
        });
        res.end(bytes);
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
        const manifestUrl = 'http://127.0.0.1:' + server.address().port + '/manifest.json';
        const reply = await page.evaluate(message => new Promise((resolve, reject) => {
            const worker = new Worker('/web_pak_fd_worker.mjs', { type: 'module' });
            const timer = setTimeout(() => { worker.terminate(); reject(Error('High-offset fd test timed out')); }, 30000);
            function finish() { clearTimeout(timer); worker.terminate(); }
            worker.onerror = event => { finish(); reject(Error(event.message)); };
            worker.onmessage = ({ data }) => { finish(); resolve(data); };
            worker.postMessage(message);
        }), { path, size, manifestUrl, first: byteAt(0), last: byteAt(size - 1) });
        assert.equal(reply.ok, true, reply.error);
        assert.equal(invalidRequests, 0, 'Browser attempted an unbounded or malformed PAK request');
        assert.ok(ranges.some(range => range.start === 0), 'Expected a header read');
        assert.ok(ranges.some(range => range.start > fourGiB && range.end === size),
            'The browser must send the original high-order file offset to the HTTP server');
        const transferred = ranges.reduce((sum, range) => sum + range.end - range.start, 0);
        assert.ok(transferred <= 256 * 1024, 'Expected only bounded endpoint reads');
        console.log('4 GiB + 17 byte synthetic PAK: fd high offsets verified, ' + transferred + ' response bytes');
    } finally {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
    }
}
