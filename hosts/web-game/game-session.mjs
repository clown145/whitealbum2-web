import { OpfsRangeCache } from './opfs-cache.mjs';
import { createPrefetchResolver, uiPrefetchCandidates } from './prefetch-assets.mjs';
import { scanStory } from './story-prediction.mjs';
import { StoryPrefetch } from './story-prefetch.mjs';
import { createBrowserWidgets } from './browser-widgets.mjs';
import { browserWindowMenu } from './window-menu.mjs';
import { createWorkletOutput } from './audio-device.mjs';
import { acquireGameSaveLock } from './save-lock.mjs';
import { hasPendingSaveImport, recoverSaveImport } from './save-transfer.mjs';
import { gameLanguageManifest } from './game-language.mjs';
import { RemotePakStore } from './remote-pak.mjs';
import { installStageControls } from './stage-controls.mjs';

export function installGameSession({
    canvas, stage, getCopy, status, windowNotice, showStartupPhase, hideStartupPhase,
    setButtonLabel, onRetry, onReloadRequired, localDevelopment, startupProfile, cloudAuto
}) {
    const byId = id => document.getElementById(id);
    let liveWidgets, loadStartupBundles, compiledWasm, compiledWasmUrl;
    const controls = installStageControls(stage, canvas, getCopy, () => liveWidgets?.requestClose());

    function precompileWasm(wasmFile) {
        if (typeof wasmFile !== 'string' || !wasmFile) return Promise.resolve(null);
        const url = new URL(wasmFile, import.meta.url).href;
        if (compiledWasm && compiledWasmUrl === url) return compiledWasm;
        compiledWasmUrl = url;
        const job = (async () => {
            const response = await fetch(url, { credentials: 'same-origin' });
            if (!response.ok) throw new Error(`HTTP ${response.status} (${wasmFile})`);
            const type = response.headers.get('content-type') || '';
            if (typeof WebAssembly.compileStreaming === 'function' && /\bapplication\/wasm\b/i.test(type)) {
                return await WebAssembly.compileStreaming(response);
            }
            return await WebAssembly.compile(await response.arrayBuffer());
        })();
        compiledWasm = job;
        job.catch(() => {
            if (compiledWasm === job) compiledWasm = undefined;
        });
        return job;
    }

    function requireBrowser() {
        const copy = getCopy();
        if (!globalThis.isSecureContext) throw new Error(copy.secureContext);
        if (!globalThis.crossOriginIsolated) throw new Error(copy.isolated);
        if (typeof SharedArrayBuffer !== 'function') throw new Error(copy.sharedMemory);
        if (!globalThis.WebGL2RenderingContext) throw new Error(copy.webgl);
        if (!navigator.storage?.getDirectory) throw new Error(copy.storage);
    }

    async function loadRuntime() {
        try {
            return (await import('./wa2-game.mjs')).default;
        } catch (error) {
            throw new Error(getCopy().runtimeError + ' ' + error.message);
        }
    }

    async function prepareRuntime(audio, holdSaveLock) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error(getCopy().timeout));
            }, 45000);
        });
        try {
            // resume() runs in the original button gesture, before any await.
            return await Promise.race([timeout, Promise.all([
                loadRuntime(), createWorkletOutput(audio), audio.resume(),
                navigator.storage.getDirectory().then(holdSaveLock, () => {
                    throw new Error(getCopy().openStorage);
                })
            ])]);
        } finally {
            clearTimeout(timer);
        }
    }

    return async function startSession(catalog, tag) {
        let audio, widgets, prefetch, store, persistentCache, enteredFactory = false, gameError, sessionEnded = false;
        let releaseSaveLock;
        let wakeLock, wakeRequest = 0;
        const sessionEvents = new AbortController();
        const stageVisible = () => !sessionEnded && !stage.hidden && !document.hidden;

        function resumeAudio() {
            if (stageVisible() && audio.state !== 'running' && audio.state !== 'closed') {
                void audio.resume().catch(() => {});
            }
        }

        async function updateWakeLock() {
            const request = ++wakeRequest;
            if (!stageVisible()) {
                const previous = wakeLock;
                wakeLock = undefined;
                await previous?.release().catch(() => {});
            } else if (!wakeLock && navigator.wakeLock) {
                try {
                    const lock = await navigator.wakeLock.request('screen');
                    if (request !== wakeRequest || !stageVisible()) {
                        await lock.release();
                    } else if (!lock.released) {
                        wakeLock = lock;
                        lock.addEventListener('release', () => {
                            if (wakeLock === lock) wakeLock = undefined;
                        }, {once:true});
                    }
                } catch { /* Optional browser capability. */ }
            }
        }

        function protectProgress(event) {
            if (stage.hidden || sessionEnded) return;
            event.preventDefault();
            event.returnValue = true;
        }

        async function holdSaveLock(root) {
            if (sessionEnded) return;
            let release;
            try {
                await cloudAuto?.waitForLocalWork();
                release = await acquireGameSaveLock(() => hasPendingSaveImport(root), () => recoverSaveImport(root));
            } catch (error) {
                const copy = getCopy();
                const message = error.name === 'NotSupportedError' ? copy.saveRecoveryError :
                    error.code === 'restore-failed' ? copy.restoreFailed : copy.openStorage;
                throw new Error(message, {cause:error});
            }
            if (!release) throw new Error(getCopy().busySaves);
            if (sessionEnded) await release();
            else releaseSaveLock = release;
        }

        function finish(message, cleanExit = false, runtimeExited = false) {
            // onExit follows pthread termination. A factory abort can leave workers
            // with live OPFS handles; the reload button retires that document and
            // the browser releases its Web Lock along with it.
            const storageReleased = (!enteredFactory || runtimeExited) ? releaseSaveLock?.() : undefined;
            if (sessionEnded) return;
            sessionEnded = true;
            sessionEvents.abort();
            void updateWakeLock();
            prefetch?.dispose();
            store?.stopMediaReadAhead();
            persistentCache?.dispose();
            const audioClosed = audio && audio.state !== 'closed' ? audio.close().catch(() => {}) : Promise.resolve();
            widgets?.dispose();
            liveWidgets = undefined;
            controls.setRightClickReady(false);
            controls.closeMenu(false);
            hideStartupPhase();
            stage.hidden = true;
            byId('launch-screen').hidden = false;
            status(message);
            byId('settings').disabled = false;
            if (cleanExit) {
                // EXIT_RUNTIME has finished native destructors and save closes.
                // Unload the retired Wasm workers and canvas before the next launch.
                byId('settings').disabled = true;
                void Promise.allSettled([audioClosed,storageReleased,cloudAuto?.normalExit()]).then(() => location.reload());
                return;
            }
            if (enteredFactory) {
                // A new page creates fresh pthreads and a new WebGL surface,
                // and leaves the game's OPFS saves intact.
                onReloadRequired();
                setButtonLabel('back');
            } else {
                onRetry();
                cloudAuto?.gameStartFailed();
                setButtonLabel('retry');
            }
            byId('start-game').focus({ preventScroll: true });
        }

        try {
            requireBrowser();
            // Resume the actual output context during the initiating user gesture.
            const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
            if (!Audio) throw new Error(getCopy().audio);
            audio = new Audio();
            if (!audio.audioWorklet || typeof globalThis.AudioWorkletNode !== 'function') throw new Error(getCopy().audioWorklet);
            setButtonLabel('preparing');
            showStartupPhase('runtimePhase');
            const manifest = gameLanguageManifest(catalog, tag);
            const [createGame, output] = await prepareRuntime(audio, holdSaveLock);
            globalThis.wa2AudioStats = () => output.stats();
            // Start streaming WASM fetch/compilation concurrently with startup
            // bundle preparation whenever the real Emscripten runtime is loaded.
            const wasmCompile = precompileWasm(createGame?.wa2WasmFile);
            wasmCompile.catch(() => {});
            const files = manifest.files;
            let startupCache;
            if (startupProfile) {
                showStartupPhase('openingPhase');
                if (!loadStartupBundles) {
                    const { createStartupBundleLoader } = await import('./startup-bundles.mjs');
                    loadStartupBundles = createStartupBundleLoader({ profile: startupProfile });
                }
                startupCache = await loadStartupBundles(catalog, {
                    indexUrl: new URL('./startup/index.json', import.meta.url),
                    onProgress: ({loaded, total}) => {
                        if (total > 0) showStartupPhase('openingPhase', loaded, total);
                    }
                });
                const localWithoutBundles = localDevelopment && startupCache.reason === 'index-missing';
                if (startupCache.status === 'partial' || (startupCache.status === 'unavailable' && !localWithoutBundles)) {
                    throw new Error(getCopy().openingError);
                }
            }
            const compiledModule = await wasmCompile;
            persistentCache = new OpfsRangeCache();
            store = new RemotePakStore(manifest, { startupCache, persistentCache,
                maxRangeBytes: 8 * 1024 * 1024, movieReadAhead: true, audioReadAhead: true, archiveReadAhead: true });
            try {
                const resolver = createPrefetchResolver(manifest, store.readAhead.bind(store), { language: tag });
                prefetch = new StoryPrefetch(store, resolver, scanStory, uiPrefetchCandidates);
                globalThis.wa2PrefetchStats = () => prefetch.stats();
            } catch (error) {
                console.warn('WA2 resource prediction unavailable', error);
            }
            let windowMenu;
            widgets = createBrowserWidgets(byId('wa2-widgets'), (send, changed, locale) => {
                windowMenu = browserWindowMenu(stage, send, windowNotice, state => {
                    changed(state);
                    controls.renderFullscreen(state);
                }, locale);
                return windowMenu;
            }, tag);
            controls.renderFullscreen(windowMenu.state());
            const {signal} = sessionEvents;
            const updateMute = controls.bindSession(windowMenu, output, resumeAudio, signal);
            document.addEventListener('visibilitychange', () => {
                prefetch?.setVisible(!document.hidden);
                updateMute();
                resumeAudio();
                void updateWakeLock();
            }, {signal});
            // Mouse activates on pointerdown. Touch and pen activate on pointerup.
            canvas.addEventListener('pointerdown', event => {
                if (event.pointerType === 'mouse') resumeAudio();
            }, {capture:true, signal});
            canvas.addEventListener('pointerup', event => {
                if (event.pointerType !== 'mouse') resumeAudio();
            }, {capture:true, signal});
            prefetch?.setVisible(!document.hidden);
            updateMute();
            liveWidgets = widgets;
            hideStartupPhase();
            byId('launch-screen').hidden = true;
            stage.hidden = false;
            void updateWakeLock();
            window.addEventListener('beforeunload', protectProgress, {signal});
            canvas.focus({ preventScroll: true });
            status(getCopy().loadGame);
            enteredFactory = true;
            await createGame({
                canvas, wa2Audio: output,
                ...(compiledModule && {
                    instantiateWasm(imports, receiveInstance) {
                        WebAssembly.instantiate(compiledModule, imports).then(
                            instance => receiveInstance(instance, compiledModule),
                            error => finish(getCopy().runtimeError + ' ' + (error?.message || String(error)))
                        );
                        return {};
                    },
                }),
                arguments: ['--language', tag],
                wa2Widgets: {
                    ...widgets,
                    parent(owner) {
                        widgets.parent(owner);
                        // SDL installs its canvas listeners before it registers the guest window.
                        controls.setRightClickReady(Boolean(owner) && !sessionEnded);
                    },
                },
                wa2Files: files.map(({ path, size }) => ({ path, size })),
                wa2CloudCaptureEnabled: cloudAuto ? () => cloudAuto.capturesEnabled() : undefined,
                wa2SavePublished: cloudAuto ? (path, bytes) => { void cloudAuto.publish(path,bytes); } : undefined,
                wa2StoryPosition: prefetch ? position => prefetch.position(position) : undefined,
                wa2ReadRange(index, offset, length) {
                    if (!Number.isSafeInteger(index) || !files[index]) throw new Error(getCopy().unknownFile);
                    return store.read(files[index].path, Number(offset), Number(length));
                },
                wa2ReadBuffered(index, offset, length, maxBuffer) {
                    if (!Number.isSafeInteger(index) || !files[index]) throw new Error(getCopy().unknownFile);
                    return store.readBuffered(files[index].path, Number(offset), Number(length), Number(maxBuffer));
                },
                wa2HostEvent(event, detail) {
                    console.info('WA2 host', event, detail, JSON.stringify(store.stats()));
                    if (event === 'enter') status(getCopy().entering);
                    if (event === 'frame' && detail === '1') { status(''); prefetch?.start(); }
                    if (event === 'movie-frame') prefetch?.movieFrame();
                    if (event === 'menu-bar') controls.handleMenuBar(detail);
                    if (event === 'error') { gameError = detail; status(detail); }
                },
                onAbort(reason) { finish(getCopy().aborted + ' ' + (gameError || reason)); },
                onExit(code) { finish(gameError || (code ? getCopy().exitCode + ' ' + code : getCopy().exited), code === 0 && !gameError, true); }
            });
        } catch (error) {
            finish(error.message || String(error));
        }
    };
}
