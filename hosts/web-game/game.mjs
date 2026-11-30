import { normalizeManifest, RemotePakStore } from './remote-pak.mjs';
import { OpfsRangeCache } from './opfs-cache.mjs';
import { createPrefetchResolver, uiPrefetchCandidates } from './prefetch-assets.mjs';
import { predictStory } from './story-prediction.mjs';
import { StoryPrefetch } from './story-prefetch.mjs';
import { createBrowserWidgets } from './browser-widgets.mjs';
import { createWorkletOutput } from './audio-device.mjs';

const byId = id => document.getElementById(id);
const canvas = byId('canvas'), stage = byId('stage'), launcher = byId('launcher');
function status(message) {
    byId('status').textContent = stage.hidden ? '' : message;
    byId('launch-notice').textContent = stage.hidden ? message : '';
}
const dock = byId('menu-dock'), panel = byId('menu-panel'), toggle = byId('menu-toggle');
const dismiss = byId('menu-dismiss');
const returnDialog = byId('return-dialog');
const pageUrl = new URL(location.href);
const localDevelopment = ['localhost', '127.0.0.1', '[::1]'].includes(pageUrl.hostname);
if (!localDevelopment && pageUrl.searchParams.has('manifest')) {
    pageUrl.searchParams.delete('manifest');
    history.replaceState(history.state, '', pageUrl);
}
const manifestUrl = (localDevelopment && pageUrl.searchParams.get('manifest')) || '/assets/manifest.json';
const language = byId('language');
try {
    const saved = localStorage.getItem('wa2-language');
    if ([...language.options].some(option => option.value === saved)) language.value = saved;
} catch { /* Storage can be disabled. */ }
language.addEventListener('change', () => {
    try { localStorage.setItem('wa2-language', language.value); } catch { /* Optional preference. */ }
});

let closeTimer, menuInput;
function cancelClose() { clearTimeout(closeTimer); closeTimer = undefined; }
function openMenu(input) {
    cancelClose();
    menuInput = input;
    dismiss.hidden = input !== 'touch';
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
}
function closeMenu(restore = dock.contains(document.activeElement)) {
    cancelClose();
    panel.hidden = true;
    dismiss.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    for (const group of panel.querySelectorAll('details[open]')) group.open = false;
    if (restore && !stage.hidden && !returnDialog.open) canvas.focus({ preventScroll: true });
}
function closeAfterLeave() {
    if (!panel.hidden && menuInput === 'mouse' && !closeTimer) {
        closeTimer = setTimeout(() => closeMenu(), 180);
    }
}
document.addEventListener('pointermove', event => {
    if (stage.hidden || returnDialog.open || document.querySelector('dialog[open]') || event.pointerType !== 'mouse') return;
    if (dock.contains(event.target) || event.clientY <= 20) openMenu('mouse');
    else if (!panel.hidden && menuInput === 'mouse' && !closeTimer) closeAfterLeave();
}, { passive: true });
dock.addEventListener('pointerenter', cancelClose);
dock.addEventListener('pointerleave', closeAfterLeave);
toggle.addEventListener('click', event => {
    if (!panel.hidden) return closeMenu();
    openMenu(event.detail === 0 ? 'keyboard' : 'touch');
    if (menuInput === 'keyboard') panel.querySelector('summary,button:not(:disabled)')?.focus();
});
document.addEventListener('pointerdown', event => {
    if (!panel.hidden && event.target !== dismiss && !dock.contains(event.target)) closeMenu(false);
}, { capture: true });
dismiss.addEventListener('click', () => closeMenu(true));
dock.addEventListener('wa2-menu-command', () => closeMenu());
dock.addEventListener('focusout', event => {
    if (event.relatedTarget && !dock.contains(event.relatedTarget)) closeMenu(false);
});
document.addEventListener('keydown', event => {
    if (stage.hidden || document.querySelector('dialog[open]')) return;
    if (event.key === 'Tab' && event.target === canvas && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        // SDL consumes keyboard events on the canvas. Forward only the browser
        // focus traversal key to the adjacent native menu toggle.
        event.preventDefault(); event.stopPropagation();
        closeMenu(false);
        toggle.focus({ preventScroll: true });
    } else if (event.key === 'Escape' && !panel.hidden) {
        event.preventDefault(); event.stopPropagation(); closeMenu(true);
    } else if (dock.contains(event.target)) menuInput = 'keyboard';
}, { capture: true });
byId('open-settings').addEventListener('click', () => {
    closeMenu(false);
    returnDialog.returnValue = 'stay';
    returnDialog.showModal();
});
returnDialog.addEventListener('close', () => {
    if (returnDialog.returnValue === 'return') location.reload();
    else if (panel.hidden) canvas.focus({ preventScroll: true });
});

function requireBrowser() {
    if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer !== 'function')
        throw new Error('游戏需要 HTTPS 或 localhost，并启用 COOP/COEP 跨源隔离。');
    if (!globalThis.WebGL2RenderingContext) throw new Error('此浏览器缺少 WebGL 2。');
    if (!navigator.storage?.getDirectory) throw new Error('此浏览器未提供游戏存档需要的 OPFS。');
}

async function loadManifest(value) {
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

let starting = false, needsReload = false;
launcher.addEventListener('submit', async event => {
    event.preventDefault();
    if (needsReload) return location.reload();
    if (starting) return;
    starting = true;
    try { localStorage.setItem('wa2-language', language.value); } catch { /* Optional preference. */ }
    byId('settings').disabled = true;
    let audio, widgets, prefetch, store, enteredFactory = false, gameError, sessionEnded = false;

    const visibility = () => prefetch?.setVisible(!document.hidden);

    function finish(message) {
        if (sessionEnded) return;
        sessionEnded = true;
        document.removeEventListener('visibilitychange', visibility);
        prefetch?.dispose();
        store?.stopMediaReadAhead();
        if (audio && audio.state !== 'closed') audio.close().catch(() => {});
        widgets?.dispose();
        closeMenu(false);
        stage.hidden = true;
        byId('launch-screen').hidden = false;
        status(message);
        byId('settings').disabled = false;
        if (enteredFactory) {
            // A new page creates fresh pthreads and a new WebGL surface,
            // and leaves the game's OPFS saves intact.
            needsReload = true;
            byId('start-label').textContent = '返回启动设置';
        } else {
            starting = false;
        }
        byId('start-game').focus({ preventScroll: true });
    }

    try {
        requireBrowser();
        // Resume the actual output context during the initiating user gesture.
        const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Audio) throw new Error('此浏览器未提供 Web Audio。');
        audio = new Audio();
        byId('launch-screen').hidden = true;
        stage.hidden = false;
        canvas.focus({ preventScroll: true });
        status('正在读取资源清单和游戏加载器…');
        const [manifest, createGame, output] = await Promise.all([
            loadManifest(manifestUrl), loadRuntime(), createWorkletOutput(audio), audio.resume(),
            navigator.storage.getDirectory()
        ]);
        globalThis.wa2AudioStats = () => output.stats();
        const files = manifest.files;
        store = new RemotePakStore(manifest, { persistentCache: new OpfsRangeCache(),
            maxRangeBytes: 8 * 1024 * 1024, movieReadAhead: true, audioReadAhead: true, archiveReadAhead: true });
        try {
            const resolver = createPrefetchResolver(manifest, store.readAhead.bind(store), { language: language.value });
            prefetch = new StoryPrefetch(store, resolver, predictStory, uiPrefetchCandidates);
            globalThis.wa2PrefetchStats = () => prefetch.stats();
            document.addEventListener('visibilitychange', visibility);
            visibility();
        } catch (error) {
            console.warn('WA2 resource prediction unavailable', error);
        }
        widgets = createBrowserWidgets(byId('wa2-widgets'));
        status('正在加载游戏 WASM…');
        enteredFactory = true;
        await createGame({
            canvas, wa2Audio: output,
            arguments: ['--language', byId('language').value],
            wa2Widgets: widgets, wa2Files: files.map(({ path, size }) => ({ path, size })),
            wa2StoryPosition: prefetch ? position => prefetch.position(position) : undefined,
            wa2ReadRange(index, offset, length) {
                if (!Number.isSafeInteger(index) || !files[index]) throw new Error('未知资源包序号。');
                return store.read(files[index].path, Number(offset), Number(length));
            },
            wa2HostEvent(event, detail) {
                console.info('WA2 host', event, detail, JSON.stringify(store.stats()));
                if (event === 'enter') status('正在进入共享 AOT 游戏入口…');
                if (event === 'frame' && detail === '1') { status(''); prefetch?.start(); }
                if (event === 'movie-frame') prefetch?.movieFrame();
                if (event === 'error') { gameError = detail; status(detail); }
            },
            onAbort(reason) { finish('游戏已中止：' + (gameError || reason)); },
            onExit(code) { finish(gameError || (code ? '游戏退出，返回值 ' + code : '游戏已退出。')); }
        });
    } catch (error) {
        finish(error.message || String(error));
    }
});
