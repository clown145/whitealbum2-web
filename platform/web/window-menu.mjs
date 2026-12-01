import { widgetStrings } from './widget-labels.mjs';

// Display commands in Main's Win32 MENU resources 103 and 104.
const fullscreen = 40002;
const sizes = new Map([[40004, [1280,720]], [40059, [1024,576]], [40061, [800,450]]]);

export function browserWindowMenu(stage, send, notice, onChange, language = 'zh-CN') {
    const doc = stage.ownerDocument;
    const strings = widgetStrings(language);
    const isFull = () => (doc.fullscreenElement || doc.webkitFullscreenElement) === stage;
    const enter = stage.requestFullscreen || stage.webkitRequestFullscreen;
    const leave = doc.exitFullscreen || doc.webkitExitFullscreen;
    const supported = !!enter && !!leave && (doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled) !== false;
    const listeners = new AbortController();
    let lastWindow = 40004, capWindowSize = false, explicitWindowSize = false;
    let hasSavedSize = false, hasDevice = false, startupSynchronized = false;
    let guestFullscreen, deviceWindowed;
    let displayedFull = isFull(), displayedWindow = lastWindow;
    let pending, handledEnter = false, disposed = false;
    const echoes = [];

    function state() { return {fullscreen:isFull(), windowCommand:lastWindow, supported}; }
    function refresh() {
        const full = isFull();
        if (capWindowSize && !full) {
            const [width,height] = sizes.get(lastWindow);
            stage.style.setProperty('--wa2-window-width', width+'px');
            stage.style.setProperty('--wa2-window-height', height+'px');
        } else {
            stage.style.removeProperty('--wa2-window-width');
            stage.style.removeProperty('--wa2-window-height');
        }
        if (displayedFull !== full || displayedWindow !== lastWindow) {
            displayedFull = full;
            displayedWindow = lastWindow;
            onChange?.(state());
        }
    }
    function post(id) {
        // The guest procedure echoes messages from the browser's event queue.
        // A delayed echo must not undo a newer browser transition or size.
        echoes.push(id);
        send(id);
    }
    function syncGuest() {
        const id = isFull() ? fullscreen : lastWindow;
        if (echoes.at(-1) !== id) post(id);
    }
    function syncStartup() {
        // The first RT_MENU has no checked size. Main subsequently publishes the
        // saved width and creates its D3D device, in either notification order.
        if (!disposed && hasDevice && hasSavedSize && !startupSynchronized) {
            startupSynchronized = true;
            // The D3D device can be windowed while the game's own menu and
            // OPTIONS still say fullscreen. Prefer the game's menu when ready.
            if ((guestFullscreen ?? !deviceWindowed) !== isFull()) syncGuest();
        }
    }
    function leaveOwned() {
        if (isFull() && leave) {
            try { Promise.resolve(leave.call(doc)).catch(() => {}); } catch { /* Document teardown exits fullscreen. */ }
        }
    }
    function applied(request) {
        if (request.id !== fullscreen && !request.restore) {
            lastWindow = request.id;
            capWindowSize = explicitWindowSize = true;
        }
        refresh();
        if (!request.native) post(request.id);
    }
    function rejected(request, message) {
        refresh();
        if (request.native) syncGuest();
        notice(message);
    }
    function settle(request, ok) {
        if (pending !== request) return;
        clearTimeout(request.timer);
        pending = undefined;
        if (disposed) { listeners.abort(); leaveOwned(); return; }
        if (request.next) { refresh(); switchMode(request.next); return; }
        if (ok) applied(request);
        else rejected(request, request.id === fullscreen ? strings.enterFailed : strings.exitFailed);
    }
    function switchMode(request) {
        if (disposed) return;
        if (pending) {
            if (request.id === pending.id) {
                pending.next = undefined;
                // The original OPTIONS procedure already has this command.
                if (request.native) pending.native = true;
            } else pending.next = request;
            return;
        }
        const full = request.id === fullscreen;
        if (isFull() === full) { applied(request); return; }
        if (!supported) { rejected(request, strings.fullscreenUnavailable); return; }
        if (full && request.native && doc.defaultView.navigator.userActivation?.isActive === false) {
            rejected(request, strings.gestureRequired);
            return;
        }
        pending = request;
        // Old WebKit returns void and publishes its actual result later.
        request.timer = setTimeout(() => settle(request, isFull() === full), 2500);
        try {
            const result = full ? enter.call(stage) : leave.call(doc);
            if (isFull() === full) settle(request,true);
            if (result?.then) result.then(() => {
                if (isFull() === full) settle(request,true);
            }, () => settle(request,false));
        } catch { settle(request,false); }
    }
    function changed() {
        const full = isFull();
        if (pending && full === (pending.id === fullscreen)) { settle(pending,true); return; }
        if (disposed || full === displayedFull) return;
        refresh();
        if (startupSynchronized && !pending) syncGuest();
    }
    doc.addEventListener('fullscreenchange', changed, {signal:listeners.signal});
    doc.addEventListener('webkitfullscreenchange', changed, {signal:listeners.signal});
    for (const type of ['fullscreenerror','webkitfullscreenerror']) {
        doc.addEventListener(type, () => { if (pending) settle(pending,false); }, {signal:listeners.signal});
    }
    doc.addEventListener('keyup', event => {
        if (!disposed && event.key === 'Enter' && handledEnter) {
            handledEnter = false;
            event.preventDefault(); event.stopImmediatePropagation();
        }
    }, {capture:true,signal:listeners.signal});
    doc.addEventListener('keydown', event => {
        if (disposed || stage.hidden || !stage.contains(event.target) || doc.querySelector('dialog[open]') ||
            event.key !== 'Enter' || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault(); event.stopImmediatePropagation();
        handledEnter = true;
        if (!event.repeat) {
            startupSynchronized = true;
            const restore = isFull();
            switchMode({id:restore ? lastWindow : fullscreen, native:false, restore});
        }
    }, {capture:true,signal:listeners.signal});

    return {
        supported, state,
        itemState(item) {
            const full = isFull();
            if (item.id === fullscreen) return {checked:full, disabled:full || !supported};
            if (sizes.has(item.id)) {
                const checked = !full && item.id === lastWindow;
                return {checked, disabled:checked || (!!(item.state & 3) && !(item.state & 8))};
            }
            if (item.children?.length && item.children.every(child => sizes.has(child.id))) {
                return {checked:!full, disabled:false};
            }
        },
        command(id, native = false) {
            if (id !== fullscreen && !sizes.has(id)) return false;
            if (native && echoes[0] === id) { echoes.shift(); return true; }
            // The original graphical OPTIONS handler sends this WM_COMMAND.
            // D3D startup/restoration is only a readiness signal below.
            startupSynchronized = true;
            switchMode({id,native,restore:false});
            return true;
        },
        initialPresentation(windowed) {
            deviceWindowed = windowed;
            hasDevice = true;
            syncStartup();
        },
        observe(items) {
            if (explicitWindowSize) return;
            const checked = new Set();
            let fullItem;
            function visit(entries) {
                for (const item of entries) {
                    if (item.id === fullscreen) fullItem = item;
                    if (sizes.has(item.id) && (item.state & 8)) checked.add(item.id);
                    if (item.children) visit(item.children);
                }
            }
            visit(items);
            if (checked.size !== 1) return;
            const [id] = checked;
            if (fullItem) guestFullscreen = Boolean(fullItem.state & 3);
            if (!hasSavedSize || id !== lastWindow) {
                // A remembered size from fullscreen is the guest's fallback.
                // Only a windowed preference limits the initial CSS viewport.
                capWindowSize = hasSavedSize || (guestFullscreen !== true && id !== 40004);
                hasSavedSize = true;
                lastWindow = id;
                refresh();
            }
            syncStartup();
        },
        dispose() {
            disposed = true;
            echoes.length = 0;
            // A legacy request might still enter fullscreen after teardown.
            if (pending?.id === fullscreen) return;
            clearTimeout(pending?.timer);
            pending = undefined;
            listeners.abort();
            leaveOwned();
        },
    };
}
