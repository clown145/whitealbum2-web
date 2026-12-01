// SDL listens for touch events on #canvas and resize events on window.
// DOM overlays use the visible viewport, which can shrink independently for an IME.
const touchJoinMs = 120, twoFingerTapMs = 300, touchSlopPx = 12;

export function installGameViewport(stage, canvas) {
    const viewport = window.visualViewport;
    function updateDialogs() {
        if (!viewport) return;
        for (const [name, value] of [['width', viewport.width], ['height', viewport.height],
            ['left', viewport.offsetLeft], ['top', viewport.offsetTop]]) {
            stage.style.setProperty('--visible-' + name, value + 'px');
        }
    }
    updateDialogs();
    viewport?.addEventListener('scroll', updateDialogs, {passive:true});
    viewport?.addEventListener('resize', () => {
        updateDialogs();
        const input = document.activeElement;
        const scroller = input?.closest('.wa2-dialog-viewport');
        if (!scroller) return;
        const field = input.getBoundingClientRect(), box = scroller.getBoundingClientRect();
        if (field.bottom > box.bottom) scroller.scrollTop += field.bottom - box.bottom;
        else if (field.top < box.top) scroller.scrollTop -= box.top - field.top;
    }, {passive:true});

    // Safe inset changes can resize the picture without a window event.
    // SDL owns the backing store and its input transform.
    const geometry = () => {
        const box = canvas.getBoundingClientRect();
        return box.width + '/' + box.height + '/' + window.devicePixelRatio;
    };
    let notified = geometry();
    window.addEventListener('resize', () => { notified = geometry(); updateDialogs(); }, {passive:true});
    new ResizeObserver(() => {
        if (stage.hidden || geometry() === notified) return;
        window.dispatchEvent(new Event('resize'));
    }).observe(canvas);

    // Keep the game-relative location across orientation and size changes.
    let lastPoint = {x:.5, y:.5};
    function picturePoint(clientX, clientY) {
        const box = canvas.getBoundingClientRect();
        if (!box.width || !box.height) return lastPoint;
        return {x:Math.max(0, Math.min(1, (clientX - box.left) / box.width)),
            y:Math.max(0, Math.min(1, (clientY - box.top) / box.height))};
    }
    const canUseCanvas = () => !stage.hidden && !document.hidden;
    function rightClick({x,y}) {
        const box = canvas.getBoundingClientRect();
        if (!canUseCanvas() || document.querySelector('dialog[open]') || !box.width || !box.height) return;
        const at = {bubbles:true, cancelable:true, view:window,
            clientX:box.left + Math.min(box.width - 1, x * box.width),
            clientY:box.top + Math.min(box.height - 1, y * box.height)};
        canvas.dispatchEvent(new MouseEvent('mousemove', at));
        canvas.dispatchEvent(new MouseEvent('mousedown', {...at, button:2, buttons:2}));
        canvas.dispatchEvent(new MouseEvent('mouseup', {...at, button:2, buttons:0}));
    }

    let touch, replayedStart;
    function commitSingleTouch() {
        clearTimeout(touch.timer);
        touch.mode = canUseCanvas() ? 'single' : 'blocked';
        if (touch.mode !== 'single') return;
        const {clientX, clientY} = touch.primary;
        lastPoint = picturePoint(clientX, clientY);
        // Reuse the original TouchLists so SDL's usual touch mapping is used.
        replayedStart = touch.start;
        canvas.dispatchEvent(replayedStart);
        replayedStart = undefined;
    }

    function handleTouch(event) {
        if (event === replayedStart) return;
        // Suppress compatibility mouse input on the main thread before SDL's
        // asynchronous touch callback can run on the game thread.
        if (event.cancelable) event.preventDefault();
        const {type, changedTouches, targetTouches, touches, timeStamp} = event;
        if (type === 'touchstart') {
            event.stopImmediatePropagation();
            if (!touch) {
                if (!changedTouches.length) return;
                touch = {mode:'waiting', start:event, primary:changedTouches[0], points:new Map(),
                    timer:setTimeout(commitSingleTouch, touchJoinMs)};
                if (canUseCanvas()) canvas.focus({preventScroll:true});
            }
            if (touch.mode === 'two-finger') touch.mode = 'blocked';
            if (touch.mode !== 'waiting') return;
            for (const point of changedTouches) touch.points.set(point.identifier, point);
            if (touches.length !== targetTouches.length || touch.points.size > 2) {
                clearTimeout(touch.timer);
                touch.mode = 'blocked';
            } else if (touch.points.size === 2) {
                if (timeStamp - touch.start.timeStamp > touchJoinMs) commitSingleTouch();
                else {
                    clearTimeout(touch.timer);
                    touch.mode = 'two-finger';
                }
            }
            return;
        }
        if (!touch) {
            event.stopImmediatePropagation();
            return;
        }
        const changed = Array.from(changedTouches);
        const moved = touch.mode !== 'single' && touch.mode !== 'blocked' && changed.some(point => {
            const start = touch.points.get(point.identifier);
            return start && Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) > touchSlopPx;
        });
        if (touch.mode === 'waiting') {
            if (type === 'touchcancel') {
                clearTimeout(touch.timer);
                touch.mode = 'blocked';
            } else if (moved || type === 'touchend') commitSingleTouch();
        }
        if (touch.mode === 'two-finger') {
            if (type === 'touchcancel' || moved || touches.length !== targetTouches.length ||
                timeStamp - touch.start.timeStamp > twoFingerTapMs) {
                touch.mode = 'blocked';
            } else if (type === 'touchend' && !targetTouches.length) {
                const [a,b] = touch.points.values();
                rightClick(picturePoint((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2));
            }
        }
        const primary = touch.mode === 'single' && changed.find(point => point.identifier === touch.primary.identifier);
        if (primary) lastPoint = picturePoint(primary.clientX, primary.clientY);
        else event.stopImmediatePropagation();
        if (!targetTouches.length) touch = undefined;
    }

    // SDL maps the first finger down to a left press. Hold it until a second
    // finger can join, or until release or movement establishes a single touch.
    for (const type of ['touchstart','touchmove','touchend','touchcancel']) {
        canvas.addEventListener(type, handleTouch, {capture:true, passive:false});
    }
    for (const type of ['pointerdown','pointermove']) canvas.addEventListener(type, event => {
        if (event.isPrimary && event.pointerType === 'pen') lastPoint = picturePoint(event.clientX, event.clientY);
    }, {passive:true});
    canvas.addEventListener('contextmenu', event => event.preventDefault());
    return () => rightClick(lastPoint);
}
