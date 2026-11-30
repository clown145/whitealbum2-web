// IDs of the display items in Main's Win32 MENU resources (103 and 104).
// All game decisions, confirmation dialogs and persistence still run in the guest.
const fullscreen = 40002;
const sizes = new Map([[40004, [1280,720]], [40059, [1024,576]], [40061, [800,450]]]);

export function browserWindowMenu(stage, send, notice) {
    const doc = stage.ownerDocument;
    const current = () => doc.fullscreenElement || doc.webkitFullscreenElement;
    const enter = stage.requestFullscreen || stage.webkitRequestFullscreen;
    const leave = doc.exitFullscreen || doc.webkitExitFullscreen;
    const supported = !!enter && !!leave && (doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled) !== false;
    const listeners = new AbortController();
    let lastWindow = 40004, sized = false, wasFull = current() === stage;
    let pending, prompt, restoreReply, initialSizeKnown = false, suppressOffer = false, guestWantsFull = false;
    let lastDeviceWindowed, handledEnter = false, disposed = false;
    function layout() {
        const [width, height] = sizes.get(lastWindow);
        if (sized && current() !== stage) {
            stage.style.setProperty('--wa2-window-width', width+'px');
            stage.style.setProperty('--wa2-window-height', height+'px');
        } else {
            stage.style.removeProperty('--wa2-window-width');
            stage.style.removeProperty('--wa2-window-height');
        }
    }
    function clearPrompt() { prompt?.remove(); prompt = null; }
    function restoreWindow() { restoreReply = lastWindow; send(lastWindow); }
    function ask() {
        if (prompt || disposed) return;
        prompt = doc.createElement('div');
        prompt.className = 'wa2-window-prompt';
        const accept = doc.createElement('button'), cancel = doc.createElement('button');
        accept.type = cancel.type = 'button';
        accept.textContent = '进入全屏';
        cancel.textContent = '保持窗口';
        accept.onclick = () => { clearPrompt(); switchMode(fullscreen, true, true); };
        cancel.onclick = () => { clearPrompt(); suppressOffer = true; restoreWindow(); };
        prompt.append(accept, cancel);
        stage.append(prompt);
    }
    function leaveOwned() {
        if (current() === stage && leave) {
            try { Promise.resolve(leave.call(doc)).catch(() => {}); } catch { /* Document teardown exits fullscreen. */ }
        }
    }
    function settle(operation, ok) {
        if (pending !== operation) return;
        clearTimeout(operation.timer);
        pending = undefined;
        if (disposed) {
            listeners.abort();
            leaveOwned();
            return;
        }
        wasFull = current() === stage;
        layout();
        if (operation.returnToWindow) { switchMode(lastWindow, true, false, true); return; }
        if (ok) {
            if (!operation.native) {
                if (operation.restore) restoreWindow();
                else send(operation.id);
            }
        } else {
            if (operation.native) {
                suppressOffer = true;
                if (wasFull) send(fullscreen);
                else restoreWindow();
            }
            notice(operation.full ? '无法进入全屏，可在游戏菜单中重新选择。' : '无法退出全屏，请按 Esc。');
        }
    }
    function changed() {
        const active = current() === stage;
        if (pending && active === pending.full) { settle(pending, true); return; }
        const escaped = wasFull && !active && !disposed;
        wasFull = active;
        layout();
        if (escaped) {
            suppressOffer = true;
            restoreWindow();
        }
    }
    function switchMode(id, native, fromPrompt = false, restore = false) {
        if (disposed || pending) return;
        const full = id === fullscreen;
        if (full && native && prompt) return;
        clearPrompt();
        if (!full && !restore) {
            lastWindow = id;
            sized = initialSizeKnown = true;
        }
        if ((current() === stage) === full) {
            layout();
            if (!native) send(id);
            return;
        }
        if (!supported) {
            if (native && full && !suppressOffer) { suppressOffer = true; restoreWindow(); }
            notice('此浏览器暂不支持全屏显示。');
            return;
        }
        if (full && native && !fromPrompt && !doc.defaultView.navigator.userActivation?.isActive) {
            if (!suppressOffer) ask();
            return;
        }
        const operation = {id, native, full, restore};
        pending = operation;
        // Legacy WebKit returns void and updates its fullscreen element later.
        // Both APIs publish fullscreenchange; a settling Promise may arrive first.
        operation.timer = setTimeout(() => settle(operation, (current() === stage) === full), 2500);
        try {
            const result = full ? enter.call(stage) : leave.call(doc);
            if ((current() === stage) === full) settle(operation, true);
            if (result?.then) result.then(() => {
                if ((current() === stage) === full) settle(operation, true);
            }, () => settle(operation, false));
        } catch { settle(operation, false); }
    }
    doc.addEventListener('fullscreenchange', changed, {signal:listeners.signal});
    doc.addEventListener('webkitfullscreenchange', changed, {signal:listeners.signal});
    for (const type of ['fullscreenerror','webkitfullscreenerror']) {
        doc.addEventListener(type, () => { if (pending) settle(pending, false); }, {signal:listeners.signal});
    }
    doc.addEventListener('keyup', event => {
        if (!disposed && event.key === 'Enter' && handledEnter) {
            handledEnter = false;
            event.preventDefault(); event.stopImmediatePropagation();
        }
    }, {capture:true, signal:listeners.signal});
    doc.addEventListener('keydown', event => {
        if (disposed || stage.hidden || !stage.contains(event.target) || doc.querySelector('dialog[open]') ||
            event.key !== 'Enter' || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        handledEnter = true;
        if (!event.repeat) {
            suppressOffer = false;
            const exiting = current() === stage;
            switchMode(exiting ? lastWindow : fullscreen, false, false, exiting);
        }
    }, {capture:true, signal:listeners.signal});
    return {
        supported,
        command(id, native = false) {
            if (id !== fullscreen && !sizes.has(id)) return false;
            if (id === fullscreen && (!native || !guestWantsFull)) suppressOffer = false;
            if (native) guestWantsFull = id === fullscreen;
            // Dispatch of the window command following a browser Escape must
            // preserve whether the previous default size filled the viewport.
            const restored = native && restoreReply === id;
            restoreReply = undefined;
            if (restored) return true;
            switchMode(id, native);
            return true;
        },
        enabled(id) { return id !== fullscreen || supported; },
        initialPresentation(windowed) {
            const returnedToWindow = windowed && lastDeviceWindowed === false;
            lastDeviceWindowed = windowed;
            if (!windowed && !suppressOffer) { guestWantsFull = true; switchMode(fullscreen, true); }
            if (returnedToWindow) {
                guestWantsFull = false;
                clearPrompt();
                if (pending?.full) pending.returnToWindow = true;
                else switchMode(lastWindow, true, false, true);
            }
        },
        observe(items) {
            if (initialSizeKnown) return;
            for (const item of items) {
                if (sizes.has(item.id) && (item.state & 8)) {
                    lastWindow = item.id;
                    initialSizeKnown = true;
                    sized = item.id !== 40004; // A fresh game's default fills the viewport.
                    layout(); return;
                }
                if (item.children?.length) this.observe(item.children);
            }
        },
        dispose() {
            disposed = true;
            clearPrompt();
            // An in-flight legacy request may still enter fullscreen after teardown.
            // Its change/error listener or bounded timeout releases this stage.
            if (pending?.full) return;
            clearTimeout(pending?.timer);
            pending = undefined;
            listeners.abort();
            leaveOwned();
        },
    };
}
