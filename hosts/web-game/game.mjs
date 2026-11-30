import { normalizeManifest, RemotePakStore } from './remote-pak.mjs';
import { OpfsRangeCache } from './opfs-cache.mjs';
import { createBrowserWidgets } from './browser-widgets.mjs';
import { createWorkletOutput } from './audio-device.mjs';

const byId = id => document.getElementById(id);
const status = message => { byId('status').textContent = message; };
const preferred = new URL(location.href).searchParams.get('manifest');
if (preferred) byId('manifest').value = preferred;

function requireBrowser() {
    if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer !== 'function')
        throw new Error('游戏需要 HTTPS 或 localhost，并启用 COOP/COEP 跨源隔离。');
    if (!globalThis.WebGL2RenderingContext) throw new Error('此浏览器缺少 WebGL 2。');
    if (!navigator.storage?.getDirectory) throw new Error('此浏览器未提供游戏存档需要的 OPFS。');
}

async function loadManifest(value) {
    if (!value) throw new Error('请填写资源清单地址。');
    const url = new URL(value, document.baseURI);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
        throw new Error('请使用 HTTP 或 HTTPS 的资源清单地址。');
    const response = await fetch(url, { credentials: 'omit', cache: 'no-store' });
    if (!response.ok) throw new Error('清单请求失败 (HTTP ' + response.status + ')');
    const manifest = normalizeManifest(await response.json(), response.url);
    if (!manifest.files.length) throw new Error('清单中没有资源包。');
    return manifest;
}

async function loadRuntime() {
    try {
        return (await import('./wa2-game.mjs')).default;
    } catch (error) {
        throw new Error('无法加载共享 AOT 游戏构建 wa2-game.mjs。' + error.message);
    }
}

let starting = false;
byId('launcher').addEventListener('submit', async event => {
    event.preventDefault();
    if (starting) return;
    starting = true;
    byId('settings').disabled = true;
    let audio, widgets, enteredFactory = false, gameError, sessionEnded = false;

    function finish(message) {
        if (sessionEnded) return;
        sessionEnded = true;
        status(message);
        if (audio && audio.state !== 'closed') audio.close().catch(() => {});
        widgets?.dispose();
        if (enteredFactory) {
            // A new page creates fresh pthreads and a new WebGL surface,
            // and leaves the game's OPFS saves intact.
            byId('restart').hidden = false;
        } else {
            byId('settings').disabled = false;
            starting = false;
        }
    }

    try {
        requireBrowser();
        // Resume the actual output context during the initiating user gesture.
        const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Audio) throw new Error('此浏览器未提供 Web Audio。');
        audio = new Audio();
        status('正在读取资源清单和游戏加载器…');
        const [manifest, createGame, output] = await Promise.all([
            loadManifest(byId('manifest').value.trim()), loadRuntime(), createWorkletOutput(audio), audio.resume(),
            navigator.storage.getDirectory()
        ]);
        globalThis.wa2AudioStats = () => output.stats();
        const files = manifest.files;
        const store = new RemotePakStore(manifest, { persistentCache: new OpfsRangeCache(), movieReadAhead: true });
        widgets = createBrowserWidgets(byId('wa2-widgets'));
        byId('stage').hidden = false;
        byId('canvas').focus();
        status('正在加载游戏 WASM…');
        enteredFactory = true;
        await createGame({
            canvas: byId('canvas'), wa2Audio: output,
            arguments: ['--language', byId('language').value],
            wa2Widgets: widgets, wa2Files: files.map(({ path, size }) => ({ path, size })),
            wa2ReadRange(index, offset, length) {
                if (!Number.isSafeInteger(index) || !files[index]) throw new Error('未知资源包序号。');
                return store.read(files[index].path, Number(offset), Number(length));
            },
            wa2HostEvent(event, detail) {
                console.info('WA2 host', event, detail, JSON.stringify(store.stats()));
                if (event === 'enter') status('正在进入共享 AOT 游戏入口…');
                if (event === 'frame' && detail === '1') status('游戏已提交首帧。');
                if (event === 'error') { gameError = detail; status(detail); }
            },
            onAbort(reason) { finish('游戏已中止：' + (gameError || reason)); },
            onExit(code) { finish(gameError || (code ? '游戏退出，返回值 ' + code : '游戏已退出。')); }
        });
    } catch (error) {
        finish(error.message || String(error));
    }
});
byId('restart').addEventListener('click', () => location.reload());
