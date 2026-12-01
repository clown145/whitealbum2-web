import { widgetStrings } from './widget-labels.mjs';

// Display commands in Main's Win32 MENU resources 103 and 104.
const fullscreen = 40002;
const fitWindow = 40004;
const windowCommands = new Set([fitWindow, 40059, 40061]);

export function browserWindowMenu(stage, send, notice, onChange, language = 'zh-CN') {
    const doc = stage.ownerDocument;
    const strings = widgetStrings(language);
    const isFull = () => (doc.fullscreenElement || doc.webkitFullscreenElement) === stage;
    const enter = stage.requestFullscreen || stage.webkitRequestFullscreen;
    const leave = doc.exitFullscreen || doc.webkitExitFullscreen;
    const supported = !!enter && !!leave && (doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled) !== false;
    const listeners = new AbortController();
    let savedWindowCommand, guestFullscreen, deviceWindowed, startupSynchronized = false;
    let displayedFull = isFull();
    let pending, handledEnter = false, disposed = false;
    const echoes = [];

    function state() { return {fullscreen:isFull(), windowCommand:fitWindow, supported}; }
    function refresh() {
        const full = isFull();
        if (displayedFull !== full) {
            displayedFull = full;
            onChange?.(state());
        }
    }
    function syncGuest() {
        const id = isFull() ? fullscreen : fitWindow;
        if (echoes.at(-1) === id) return true;
        // The guest procedure echoes messages from the browser's event queue.
        // A delayed echo must not undo a newer browser transition.
        echoes.push(id);
        if (send(id) !== false) return true;
        echoes.pop(); // The shortcut can run before the guest window exists.
        return false;
    }
    function syncStartup() {
        // The first RT_MENU has no checked size. Main subsequently publishes the
        // saved width and creates its D3D device, in either notification order.
        if (disposed || pending || deviceWindowed === undefined || !savedWindowCommand || startupSynchronized) return;
        // The D3D device can be windowed while the game's own menu and
        // OPTIONS still say fullscreen. Prefer the game's menu when ready.
        const full = isFull();
        const matches = (guestFullscreen ?? !deviceWindowed) === full && (full || savedWindowCommand === fitWindow);
        startupSynchronized = matches || syncGuest();
    }
    function leaveOwned() {
        if (isFull() && leave) {
            try { Promise.resolve(leave.call(doc)).catch(() => {}); } catch { /* Document teardown exits fullscreen. */ }
        }
    }
    function applied(request) {
        refresh();
        if (request.nativeCommand === request.id || syncGuest()) startupSynchronized = true;
        syncStartup();
    }
    function rejected(request, message) {
        refresh();
        if (request.nativeCommand && syncGuest()) startupSynchronized = true;
        syncStartup();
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
                // The original OPTIONS procedure already has this command.
                if (request.nativeCommand || pending.next) pending.nativeCommand = request.nativeCommand;
                pending.next = undefined;
            } else pending.next = request;
            return;
        }
        const full = request.id === fullscreen;
        if (isFull() === full) { applied(request); return; }
        if (!supported) { rejected(request, strings.fullscreenUnavailable); return; }
        if (full && request.nativeCommand && doc.defaultView.navigator.userActivation?.isActive === false) {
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
        if (!pending && syncGuest()) startupSynchronized = true;
        syncStartup();
    }
    function command(id, native = false) {
        if (id !== fullscreen && !windowCommands.has(id)) return false;
        if (native && echoes[0] === id) { echoes.shift(); return true; }
        // OPTIONS can still send the size remembered by an earlier release.
        // Let the source procedure finish, then restore the fit-window size.
        switchMode({id:id === fullscreen ? fullscreen : fitWindow, nativeCommand:native ? id : undefined});
        return true;
    }
    function toggle() { return command(isFull() ? fitWindow : fullscreen); }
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
        if (!event.repeat) toggle();
    }, {capture:true,signal:listeners.signal});

    return {
        supported, state, command, toggle,
        itemState(item) {
            const full = isFull();
            if (item.id === fullscreen) return {checked:full, disabled:full || !supported};
            if (item.id === fitWindow) return {checked:!full, disabled:!full};
        },
        initialPresentation(windowed) {
            deviceWindowed = windowed;
            syncStartup();
        },
        observe(items) {
            if (startupSynchronized) return;
            const checked = new Set();
            let fullItem;
            function visit(entries) {
                for (const item of entries) {
                    if (item.id === fullscreen) fullItem = item;
                    if (windowCommands.has(item.id) && (item.state & 8)) checked.add(item.id);
                    if (item.children) visit(item.children);
                }
            }
            visit(items);
            if (checked.size !== 1) return;
            [savedWindowCommand] = checked;
            guestFullscreen = fullItem ? Boolean(fullItem.state & 3) : undefined;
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
