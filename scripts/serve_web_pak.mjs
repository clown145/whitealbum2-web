import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { webContentType } from "./stage_web_site.mjs";

// These archives contain only constructed data. Keep the selected member far
// away from the directory so an accidental full download shows up in the trace.
export function demoArchive(kcap) {
    const bytes = Buffer.alloc(2 * 1024 * 1024);
    const memberOffset = 1024 * 1024 + 37;
    const decoded = Buffer.from("WA2WA2");
    const lzss = Buffer.from([7, 87, 65, 50, 0xee, 0xf0]);
    const headerSize = kcap ? 16 : 8;
    const stride = kcap ? 44 : 40;
    const directoryEnd = headerSize + 2 * stride;
    const prefix = kcap ? 8 : 4;
    const storedSize = prefix + lzss.length;
    bytes.write(kcap ? "KCAP" : "LAC\0");
    bytes.writeUInt32LE(2, headerSize - 4);
    function entry(index, name, compressed, offset, size) {
        const at = headerSize + index * stride;
        if (kcap) {
            bytes.writeUInt32LE(Number(compressed), at);
            bytes.write(name, at + 4);
            bytes.writeUInt32LE(offset, at + 36);
            bytes.writeUInt32LE(size, at + 40);
        } else {
            for (const [i, value] of Buffer.from(name).entries()) bytes[at + i] = value ^ 255;
            bytes[at + 31] = Number(compressed);
            bytes.writeUInt32LE(size, at + 32);
            bytes.writeUInt32LE(offset, at + 36);
        }
    }
    entry(0, "intro.txt", true, memberOffset, storedSize);
    entry(1, "unselected.bin", false, directoryEnd, memberOffset - directoryEnd);
    if (kcap) bytes.writeUInt32LE(storedSize, memberOffset);
    bytes.writeUInt32LE(decoded.length, memberOffset + prefix - 4);
    lzss.copy(bytes, memberOffset + prefix);
    return { bytes, decoded, directoryEnd, memberOffset, storedSize };
}

// A recognizable ASF header plus deterministic bytes exercises seeking only.
export function demoMedia() {
    const bytes = Buffer.alloc(384 * 1024);
    for (let at = 0; at < bytes.length; at++) bytes[at] = (at * 13 + 7) & 255;
    Buffer.from("3026b2758e66cf11a6d900aa0062ce6c", "hex").copy(bytes);
    return bytes;
}

export async function serveWebPak(site, { port = 0, onRequest = () => {}, localRoot, game = false, fixture = false } = {}) {
    const root = await realpath(site);
    if (fixture && (localRoot || await readFile(resolve(root, '.wa2-stage'), 'utf8') !== 'fixture\n'))
        throw new Error('Use a stage created by stage_web_site.mjs fixture without a local resource directory');
    game ||= fixture;
    const local = localRoot ? await (await import("./local_web_paks.mjs")).localPakOrigin(localRoot, { includeArtwork: game }) : null;
    const archives = new Map();
    if (fixture) {
        const { fixtureFiles } = await import('../tests/fixtures/web-game/assets.mjs');
        for (const { path, etag } of fixtureFiles) archives.set(path, { bytes: Buffer.from([0]), etag });
    } else {
        for (const [path, kcap] of [["demo.pak", true], ["IC/demo-lac.pak", false]]) {
            const archive = demoArchive(kcap);
            const etag = '"' + createHash("sha256").update(archive.bytes).digest("hex") + '"';
            archives.set(path, { ...archive, etag });
        }
        const media = demoMedia();
        archives.set("test-movie.pak", { bytes: media, etag: '"' + createHash("sha256").update(media).digest("hex") + '"' });
    }
    const manifest = { version: 1, files: [...archives].map(([path, { bytes, etag }]) =>
        ({ path, url: "./" + path, size: bytes.length, etag })) };
    const server = createServer(async (req, res) => {
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        const end = (status) => { res.writeHead(status); res.end(); };
        try {
            const port = req.socket.localPort;
            const suffix = port === 80 ? "" : ":" + port;
            const localHosts = ["127.0.0.1" + suffix, "localhost" + suffix];
            if (!localHosts.includes(req.headers.host)) return end(403);
            if (!["GET", "HEAD"].includes(req.method)) return end(405);
            const url = new URL(req.url, "http://localhost");
            const { pathname } = url;
            if (game && pathname === "/assets/manifest.json") {
                // Resolve the manifest's relative file URLs in its original directory.
                res.writeHead(302, { Location: local ? "/local/manifest.json" : "/demo/manifest.json" });
                return res.end();
            }
            if (!game && ["/", "/index.html"].includes(pathname) && !url.searchParams.has("manifest")) {
                url.searchParams.set("manifest", local ? "/local/manifest.json" : "/demo/manifest.json");
                res.writeHead(302, { Location: pathname + url.search });
                return res.end();
            }
            if (local && await local.serve(req, res, pathname, onRequest)) return;
            if (pathname === "/demo/manifest.json") {
                res.setHeader("Content-Type", "application/json");
                return res.end(JSON.stringify(manifest));
            }
            const path = pathname.slice("/demo/".length);
            if (pathname.startsWith("/demo/") && archives.has(path)) {
                const { bytes, etag } = archives.get(path);
                res.setHeader("ETag", etag);
                res.setHeader("Accept-Ranges", "bytes");
                res.setHeader("Content-Type", "application/octet-stream");
                if (req.headers["if-match"] && req.headers["if-match"] !== etag) return end(412);
                const range = req.headers.range;
                let start = 0, endExclusive = bytes.length, status = 200;
                if (range && (!req.headers["if-range"] || req.headers["if-range"] === etag)) {
                    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
                    start = match ? Number(match[1]) : -1;
                    endExclusive = match ? Math.min(bytes.length, Number(match[2]) + 1) : 0;
                    if (start < 0 || start >= endExclusive) {
                        res.setHeader("Content-Range", "bytes */" + bytes.length);
                        return end(416);
                    }
                    status = 206;
                    res.setHeader("Content-Range", `bytes ${start}-${endExclusive - 1}/${bytes.length}`);
                }
                onRequest({ path, method: req.method, status, start, endExclusive });
                res.setHeader("Content-Length", endExclusive - start);
                res.writeHead(status);
                return res.end(req.method === "GET" ? bytes.subarray(start, endExclusive) : undefined);
            }
            const name = pathname === "/" ? "index.html" : pathname.slice(1);
            const type = webContentType(name);
            if (!type || (!game && name.includes('/'))) return end(404);
            const file = await realpath(resolve(root, name));
            if (!file.startsWith(root + sep)) return end(404);
            const info = await stat(file);
            if (!info.isFile()) return end(404);
            res.writeHead(200, { "Content-Type": type, "Content-Length": info.size });
            if (req.method === "HEAD") return res.end();
            createReadStream(file).on("error", () => res.destroy()).pipe(res);
        } catch {
            if (!res.headersSent) end(404);
            else res.destroy();
        }
    });
    await new Promise((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", ok));
    return {
        url: "http://127.0.0.1:" + server.address().port,
        async close() {
            const closed = new Promise((ok) => server.close(ok));
            server.closeAllConnections();
            await closed;
        }
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const [site = "build/web-pak/site", portArg = '8080', ...options] = process.argv.slice(2);
    const fixture = options.includes('--fixture');
    const game = fixture || options.includes('--game');
    const localRoot = options.find(option => !option.startsWith('--'));
    const { url } = await serveWebPak(site, { port: Number(portArg), localRoot, game, fixture });
    const label = fixture ? 'WA2 fixture' : game ? 'WA2 game' : 'PAK reader';
    console.log(`${label}: ${url}/${localRoot && !game ? "?manifest=/local/manifest.json" : ""}\nSynthetic manifest: ${url}/demo/manifest.json`);
}
