import { installSaveManager } from './save-manager.mjs';
import { availableGameLanguages, gameLanguageManifest } from './game-language.mjs';
import { savedLanguage, setPageLanguage } from './launcher-text.mjs';
import { installLanguagePicker } from './language-picker.mjs';
import { normalizeManifest, RemotePakStore } from './remote-pak.mjs';
import { OpfsRangeCache } from './opfs-cache.mjs';
import { loadStartupBundles } from './startup-bundles.mjs';
import { createPrefetchResolver, uiPrefetchCandidates } from './prefetch-assets.mjs';
import { predictStory } from './story-prediction.mjs';
import { StoryPrefetch } from './story-prefetch.mjs';
import { createBrowserWidgets } from './browser-widgets.mjs';
import { browserWindowMenu } from './window-menu.mjs';
import { createWorkletOutput } from './audio-device.mjs';
import { installGameViewport } from './game-viewport.mjs';
import { acquireGameSaveLock } from './save-lock.mjs';
import { hasPendingSaveImport, recoverSaveImport } from './save-transfer.mjs';

const byId = id => document.getElementById(id);
const canvas = byId('canvas'), stage = byId('stage'), launcher = byId('launcher');
const gameRightClick = installGameViewport(stage, canvas);
const progress = byId('startup-progress'), meter = byId('startup-meter'), byteLabel = byId('startup-bytes');
const mebibytes = bytes => (bytes / 1048576).toFixed(1);
function showStartupProgress(ready, total) {
    progress.hidden = false;
    meter.max = total;
    meter.value = ready;
    byteLabel.textContent = `${Math.floor(ready * 100 / total)}% · ${mebibytes(ready)} / ${mebibytes(total)} MiB`;
}
let noticeTimer;
function status(message) {
    clearTimeout(noticeTimer);
    byId('status').textContent = stage.hidden ? '' : message;
    byId('launch-notice').textContent = stage.hidden ? message : '';
}
function windowNotice(message) {
    status(message);
    noticeTimer = setTimeout(() => status(''), 4500);
}
const dock = byId('menu-dock'), panel = byId('menu-panel'), toggle = byId('menu-toggle');
const dismiss = byId('menu-dismiss');
const fullscreenButton = byId('toggle-fullscreen'), muteBackground = byId('mute-background');
const mutePreference = 'wa2-mute-background';
try { muteBackground.checked = localStorage.getItem(mutePreference) === '1'; } catch { /* Optional preference. */ }
let liveWidgets;
const pageUrl = new URL(location.href);
const localDevelopment = ['localhost', '127.0.0.1', '[::1]'].includes(pageUrl.hostname);
if (!localDevelopment && pageUrl.searchParams.has('manifest')) {
    pageUrl.searchParams.delete('manifest');
    history.replaceState(history.state, '', pageUrl);
}
const manifestUrl = (localDevelopment && pageUrl.searchParams.get('manifest')) || '/assets/manifest.json';
const language = byId('language');
const startButton = byId('start-game');
let catalog, checkingCatalog = false;
let copy = setPageLanguage(savedLanguage());
installSaveManager(() => copy);
let buttonLabel = 'loading';
function setButtonLabel(key) {
    buttonLabel = key;
    byId('start-label').textContent = copy[key];
}
setButtonLabel('loading');

const languagePicker = installLanguagePicker(language, byId('language-list'), byId('language-value'), tag => {
    copy = setPageLanguage(tag);
    setButtonLabel(buttonLabel);
    if (!needsReload) status('');
    try { localStorage.setItem('wa2-language', tag); } catch { /* Optional preference. */ }
});

let closeTimer, menuInput;
function cancelClose() { clearTimeout(closeTimer); closeTimer = undefined; }
function openMenu(input) {
    cancelClose();
    menuInput = input;
    dismiss.hidden = input !== 'touch' && !(input === 'native' && matchMedia('(hover:none), (pointer:coarse)').matches);
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
}
function closeMenu(restore = dock.contains(document.activeElement)) {
    cancelClose();
    panel.hidden = true;
    dismiss.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    for (const group of panel.querySelectorAll('details[open]')) group.open = false;
    if (restore && !stage.hidden && !document.querySelector('dialog[open]')) canvas.focus({ preventScroll: true });
}
function renderFullscreen({fullscreen, supported}) {
    fullscreenButton.hidden = !supported;
    fullscreenButton.dataset.text = fullscreen ? 'exitFullscreen' : 'enterFullscreen';
    fullscreenButton.textContent = copy[fullscreenButton.dataset.text];
}
function closeAfterLeave() {
    if (!panel.hidden && menuInput === 'mouse' && !closeTimer) {
        closeTimer = setTimeout(() => closeMenu(), 180);
    }
}
document.addEventListener('pointermove', event => {
    if (stage.hidden || document.querySelector('dialog[open]') || event.pointerType !== 'mouse') return;
    if (dock.contains(event.target) || event.clientY <= 20) openMenu('mouse');
    else if (!panel.hidden && menuInput === 'mouse' && !closeTimer) closeAfterLeave();
}, { passive: true });
dock.addEventListener('pointerenter', cancelClose);
dock.addEventListener('pointerleave', closeAfterLeave);
// Touch events stay on their starting element as a finger crosses the canvas.
// Cancel the compatibility click so the same touch cannot also select a menu command.
let edgeTouch;
toggle.addEventListener('touchstart', event => {
    event.preventDefault();
    edgeTouch = event.touches.length === 1 ? event.changedTouches[0] : undefined;
}, {passive:false});
toggle.addEventListener('touchcancel', () => { edgeTouch = undefined; });
toggle.addEventListener('touchend', event => {
    event.preventDefault();
    const start = edgeTouch;
    edgeTouch = undefined;
    if (!start || event.touches.length || document.querySelector('dialog[open]')) return;
    const end = Array.from(event.changedTouches).find(touch => touch.identifier === start.identifier);
    if (!end) return;
    const dx = Math.abs(end.clientX - start.clientX), dy = end.clientY - start.clientY;
    if (Math.hypot(dx, dy) <= 10 || (dy >= 22 && dx < dy)) openMenu('touch');
}, {passive:false});
toggle.addEventListener('click', event => {
    if (!panel.hidden) return closeMenu();
    openMenu(event.detail === 0 ? 'keyboard' : 'touch');
    if (menuInput === 'keyboard') panel.querySelector('summary,button:not(:disabled)')?.focus();
});
document.addEventListener('pointerdown', event => {
    if (panel.hidden) return;
    if (menuInput === 'native' && panel.contains(event.target) && ['touch','pen'].includes(event.pointerType)) openMenu('touch');
    else if (event.target !== dismiss && !dock.contains(event.target)) closeMenu(false);
}, { capture: true });
dismiss.addEventListener('click', () => closeMenu(true));
byId('touch-secondary').addEventListener('click', () => { closeMenu(true); gameRightClick(); });
dock.addEventListener('wa2-menu-command', () => closeMenu(true));
dock.addEventListener('focusout', event => {
    if (event.relatedTarget && !dock.contains(event.relatedTarget)) closeMenu(false);
});
document.addEventListener('keydown', event => {
    if (stage.hidden || document.querySelector('dialog[open]')) return;
    if (event.key === 'Tab' && event.target === canvas && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        // SDL consumes keyboard events on the canvas. Forward only the browser
        // focus traversal key to the menu.
        event.preventDefault(); event.stopPropagation();
        if (!panel.hidden && menuInput === 'native') {
            openMenu('keyboard');
            panel.querySelector('summary,button:not(:disabled)')?.focus();
        } else {
            closeMenu(false);
            toggle.focus({ preventScroll: true });
        }
    } else if (event.key === 'Escape' && !panel.hidden) {
        event.preventDefault(); event.stopPropagation(); closeMenu(true);
    } else if (dock.contains(event.target)) menuInput = 'keyboard';
}, { capture: true });
byId('open-settings').addEventListener('click', () => {
    closeMenu(true);
    // The original window procedure owns exit confirmation and save writes.
    liveWidgets?.requestClose();
});

function requireBrowser() {
    if (!globalThis.isSecureContext) throw new Error(copy.secureContext);
    if (!globalThis.crossOriginIsolated) throw new Error(copy.isolated);
    if (typeof SharedArrayBuffer !== 'function') throw new Error(copy.sharedMemory);
    if (!globalThis.WebGL2RenderingContext) throw new Error(copy.webgl);
    if (!navigator.storage?.getDirectory) throw new Error(copy.storage);
}

async function checkCatalog() {
    if (checkingCatalog) return;
    checkingCatalog = true;
    languagePicker.close();
    language.disabled = true;
    startButton.disabled = true;
    setButtonLabel('loading');
    status('');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
        const url = new URL(manifestUrl, document.baseURI);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
            throw new Error(copy.manifestUrl);
        const response = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const manifest = normalizeManifest(await response.json(), response.url);
        const tags = availableGameLanguages(manifest);
        if (!tags.length) throw new Error(copy.noPacks);
        languagePicker.setOptions(tags, savedLanguage(tags));
        copy = setPageLanguage(language.value);
        catalog = manifest;
        setButtonLabel('start');
    } catch (error) {
        status(controller.signal.aborted ? copy.timeout : copy.catalogError + ' ' + error.message);
        setButtonLabel('checkAgain');
    } finally {
        clearTimeout(timer);
        checkingCatalog = false;
        startButton.disabled = false;
    }
}

async function loadRuntime() {
    try {
        return (await import('./wa2-game.mjs')).default;
    } catch (error) {
        throw new Error(copy.runtimeError + ' ' + error.message);
    }
}

async function prepareRuntime(audio, holdSaveLock) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(copy.timeout));
        }, 45000);
    });
    try {
        // resume() runs in the original button gesture, before any await.
        return await Promise.race([timeout, Promise.all([
            loadRuntime(), createWorkletOutput(audio), audio.resume(),
            navigator.storage.getDirectory().then(holdSaveLock, () => {
                throw new Error(copy.openStorage);
            })
        ])]);
    } finally {
        clearTimeout(timer);
    }
}

let starting = false, needsReload = false;
launcher.addEventListener('submit', async event => {
    event.preventDefault();
    if (needsReload) return location.reload();
    if (!catalog) return checkCatalog();
    if (starting) return;
    starting = true;
    languagePicker.close();
    const tag = language.value;
    byId('settings').disabled = true;
    let audio, widgets, prefetch, store, enteredFactory = false, gameError, sessionEnded = false;
    let releaseSaveLock;
    const sessionEvents = new AbortController();
    function protectProgress(event) {
        if (stage.hidden || sessionEnded) return;
        event.preventDefault();
        event.returnValue = true;
    }

    async function holdSaveLock(root) {
        if (sessionEnded) return;
        let release;
        try {
            release = await acquireGameSaveLock(() => hasPendingSaveImport(root), () => recoverSaveImport(root));
        } catch (error) {
            const message = error.name === 'NotSupportedError' ? copy.saveRecoveryError :
                error.code === 'restore-failed' ? copy.restoreFailed : copy.openStorage;
            throw new Error(message, {cause:error});
        }
        if (!release) throw new Error(copy.busySaves);
        if (sessionEnded) await release();
        else releaseSaveLock = release;
    }

    function finish(message, cleanExit = false, runtimeExited = false) {
        // onExit follows pthread termination. A factory abort can leave workers
        // with live OPFS handles; the reload button retires that document and
        // the browser releases its Web Lock along with it.
        if (!enteredFactory || runtimeExited) releaseSaveLock?.();
        if (sessionEnded) return;
        sessionEnded = true;
        sessionEvents.abort();
        prefetch?.dispose();
        store?.stopMediaReadAhead();
        const audioClosed = audio && audio.state !== 'closed' ? audio.close().catch(() => {}) : Promise.resolve();
        widgets?.dispose();
        liveWidgets = undefined;
        closeMenu(false);
        progress.hidden = true;
        stage.hidden = true;
        byId('launch-screen').hidden = false;
        status(message);
        byId('settings').disabled = false;
        if (cleanExit) {
            // EXIT_RUNTIME has finished native destructors and save closes.
            // Unload the retired Wasm workers and canvas before the next launch.
            byId('settings').disabled = true;
            void audioClosed.then(() => location.reload());
            return;
        }
        if (enteredFactory) {
            // A new page creates fresh pthreads and a new WebGL surface,
            // and leaves the game's OPFS saves intact.
            needsReload = true;
            setButtonLabel('back');
        } else {
            starting = false;
            setButtonLabel('retry');
        }
        byId('start-game').focus({ preventScroll: true });
    }

    try {
        requireBrowser();
        // Resume the actual output context during the initiating user gesture.
        const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Audio) throw new Error(copy.audio);
        audio = new Audio();
        setButtonLabel('preparing');
        status(copy.loadRuntime);
        const manifest = gameLanguageManifest(catalog, tag);
        const [createGame, output] = await prepareRuntime(audio, holdSaveLock);
        globalThis.wa2AudioStats = () => output.stats();
        const files = manifest.files;
        status(copy.loadOpening);
        const startupCache = await loadStartupBundles(catalog, {
            indexUrl: new URL('./startup/index.json', import.meta.url),
            onProgress: ({loaded, total}) => {
                if (total > 0) showStartupProgress(loaded, total);
            }
        });
        const localWithoutBundles = localDevelopment && startupCache.reason === 'index-missing';
        if (startupCache.status === 'partial' || (startupCache.status === 'unavailable' && !localWithoutBundles)) {
            throw new Error(copy.openingError);
        }
        store = new RemotePakStore(manifest, { startupCache, persistentCache: new OpfsRangeCache(),
            maxRangeBytes: 8 * 1024 * 1024, movieReadAhead: true, audioReadAhead: true, archiveReadAhead: true });
        try {
            const resolver = createPrefetchResolver(manifest, store.readAhead.bind(store), { language: tag });
            prefetch = new StoryPrefetch(store, resolver, predictStory, uiPrefetchCandidates);
            globalThis.wa2PrefetchStats = () => prefetch.stats();
        } catch (error) {
            console.warn('WA2 resource prediction unavailable', error);
        }
        let windowMenu;
        widgets = createBrowserWidgets(byId('wa2-widgets'), (send, changed, locale) => {
            windowMenu = browserWindowMenu(stage, send, windowNotice, state => {
                changed(state);
                renderFullscreen(state);
            }, locale);
            return windowMenu;
        }, tag);
        renderFullscreen(windowMenu.state());
        const {signal} = sessionEvents;
        const updateMute = () => output.setMuted(muteBackground.checked && document.hidden);
        document.addEventListener('visibilitychange', () => {
            prefetch?.setVisible(!document.hidden);
            updateMute();
        }, {signal});
        muteBackground.addEventListener('change', () => {
            updateMute();
            try { localStorage.setItem(mutePreference, muteBackground.checked ? '1' : '0'); } catch { /* Optional preference. */ }
        }, {signal});
        fullscreenButton.addEventListener('click', () => {
            closeMenu(true);
            windowMenu.toggle();
        }, {signal});
        prefetch?.setVisible(!document.hidden);
        updateMute();
        liveWidgets = widgets;
        progress.hidden = true;
        byId('launch-screen').hidden = true;
        stage.hidden = false;
        window.addEventListener('beforeunload', protectProgress, {signal});
        canvas.focus({ preventScroll: true });
        status(copy.loadGame);
        enteredFactory = true;
        await createGame({
            canvas, wa2Audio: output,
            arguments: ['--language', tag],
            wa2Widgets: widgets, wa2Files: files.map(({ path, size }) => ({ path, size })),
            wa2StoryPosition: prefetch ? position => prefetch.position(position) : undefined,
            wa2ReadRange(index, offset, length) {
                if (!Number.isSafeInteger(index) || !files[index]) throw new Error(copy.unknownFile);
                return store.read(files[index].path, Number(offset), Number(length));
            },
            wa2HostEvent(event, detail) {
                console.info('WA2 host', event, detail, JSON.stringify(store.stats()));
                if (event === 'enter') status(copy.entering);
                if (event === 'frame' && detail === '1') { status(''); prefetch?.start(); }
                if (event === 'movie-frame') prefetch?.movieFrame();
                if (event === 'menu-bar') {
                    if (detail === 'show' && panel.hidden && !stage.hidden && !document.querySelector('dialog[open]')) openMenu('native');
                    if (detail === 'hide' && !panel.hidden && menuInput === 'native') closeMenu();
                }
                if (event === 'error') { gameError = detail; status(detail); }
            },
            onAbort(reason) { finish(copy.aborted + ' ' + (gameError || reason)); },
            onExit(code) { finish(gameError || (code ? copy.exitCode + ' ' + code : copy.exited), code === 0 && !gameError, true); }
        });
    } catch (error) {
        finish(error.message || String(error));
    }
});

// Fetch only the catalog before a user gesture. Audio and the game still start on submit.
void checkCatalog();
