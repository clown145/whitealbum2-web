// The shared title checks Sys.sav flag 202 to replay the introductory opening.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const full = process.argv.includes('--full');
const site = new URL(process.argv.slice(2).find(arg => arg !== '--full') || 'http://127.0.0.1:8081/');
if (!['localhost', '127.0.0.1'].includes(site.hostname)) throw new Error('Use a local browser game server');
const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
});
const isOpening = name => /(?:^|[/\\])mv02[01]\.pak$/i.test(name);

try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(site.href);
    await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        if (!(await root.keys().next()).done) throw new Error('A fresh, empty test storage origin is required');
        let bank = root;
        for (const folder of ['wa2-main', 'Documents', 'Leaf', 'WHITE ALBUM2'])
            bank = await bank.getDirectoryHandle(folder, { create: true });
        // See engine/progress_layout.hpp. The flags are little-endian uint32s.
        const flags = 0x80000 + 2 * 1000000;
        const bytes = new Uint8Array(flags + 0x1000);
        const position = flags + 202 * 4;
        new DataView(bytes.buffer).setUint32(position, 1, true);
        const handle = await bank.getFileHandle('Sys.sav', { create: true });
        const writer = await handle.createWritable();
        await writer.write(bytes);
        await writer.close();
        const saved = new Uint8Array(await (await handle.getFile()).arrayBuffer());
        if (saved.length !== bytes.length || !saved.every((value, i) => value === bytes[i]))
            throw new Error('Failed to seed the private IC opening test save');
    });

    const traffic = new Map();
    let graph, frame, startupRead, firstMovieTime, lastMovieTime, timer;
    const observed = new Promise((done, fail) => {
        function check() {
            if (!frame || !graph || !isOpening(graph.last_file) || !traffic.has(frame.file)) return;
            startupRead ??= { ...traffic.get(frame.file) };
            if (!full || (graph.runs > 0 && graph.completions === graph.runs)) done();
        }
        timer = setTimeout(() => fail(new Error('Timed out waiting for the IC opening')), full ? 205000 : 150000);
        page.on('pageerror', fail);
        page.on('console', message => {
            try {
                const text = message.text();
                if (/^WA2 host error |Aborted\(/.test(text)) throw new Error(text);
                const movie = /^WA2 host movie-frame (.+?) frame=(\d+) pts_us=(-?\d+) (\d+)x(\d+) /.exec(text);
                if (movie && isOpening(movie[1])) {
                    lastMovieTime = performance.now();
                    firstMovieTime ??= lastMovieTime;
                    if (+movie[2] >= 120 && +movie[3] > 3000000) {
                        frame = { file: movie[1].split(/[/\\]/).pop().toLowerCase(), frames: +movie[2],
                            ptsUs: +movie[3], width: +movie[4], height: +movie[5],
                            elapsedMs: Math.round(lastMovieTime - firstMovieTime) };
                        assert.ok(frame.width > 0 && frame.height > 0);
                        if (full && frame.frames % 600 === 0) console.log(JSON.stringify(frame));
                    }
                }
                const report = /^WA2 host movie-graph (\{.*\}) (\{.*\})$/.exec(text);
                if (report) {
                    graph = JSON.parse(report[1]);
                    if (graph.render_failures || graph.skipped_movies) throw new Error('Movie pipeline failure: ' + report[1]);
                }
                check();
            } catch (error) { fail(error); }
        });
        page.on('response', response => {
            try {
                const path = new URL(response.url()).pathname;
                if (!/^\/local\/IC\/mv02[01]\.pak$/i.test(path)) return;
                const file = path.split('/').pop().toLowerCase();
                assert.equal(response.status(), 206);
                const headers = response.headers();
                const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] || '');
                assert.ok(range, 'Missing movie Content-Range');
                const start = Number(range[1]), end = Number(range[2]) + 1, size = Number(range[3]);
                assert.ok(start >= 0 && start < end && end <= size);
                assert.equal(Number(headers['content-length']), end - start);
                const streamed = traffic.get(file) || { file, size, responses: 0, bytes: 0,
                    minOffset: size, maxEndExclusive: 0 };
                assert.equal(streamed.size, size);
                ++streamed.responses;
                streamed.bytes += end - start;
                streamed.minOffset = Math.min(streamed.minOffset, start);
                streamed.maxEndExclusive = Math.max(streamed.maxEndExclusive, end);
                traffic.set(file, streamed);
                check();
            } catch (error) { fail(error); }
        });
    });
    try {
        await Promise.all([observed, page.locator('#launcher button[type=submit]').click()]);
        assert.ok(graph.runs > 0 && graph.renders > 0, 'Expected a running, rendered movie graph');
        assert.ok(startupRead.bytes > 0 && startupRead.bytes < startupRead.size, 'Expected presentation before a full movie download');
        if (full) assert.ok(frame.ptsUs > 120000000, 'OP ended before its final sequence');
        console.log(JSON.stringify({ flag: 202, frame, graph, startupRead, traffic: [...traffic.values()] }));
    } catch (error) {
        console.error(JSON.stringify({ frame, graph, traffic: [...traffic.values()] }));
        throw error;
    } finally {
        clearTimeout(timer);
    }
} finally {
    await browser.close();
}
