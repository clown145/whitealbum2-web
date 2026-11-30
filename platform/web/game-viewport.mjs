// SDL listens for touch events on #canvas and resize events on window.
// DOM overlays use the visible viewport, which can shrink independently for an IME.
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

    // A CSS size selection or a changed safe inset can resize the picture
    // without a window event. SDL owns the backing store and its input transform.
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

    // Main-thread cancellation suppresses the browser's compatibility mouse
    // click even when SDL processes the real touch asynchronously on a pthread.
    for (const type of ['touchstart','touchend']) canvas.addEventListener(type, event => {
        if (event.cancelable) event.preventDefault();
        if (type === 'touchstart') canvas.focus({preventScroll:true});
    }, {passive:false});
    canvas.addEventListener('contextmenu', event => event.preventDefault());

    // Keep the game-relative location across orientation and size changes.
    let x = .5, y = .5;
    for (const type of ['pointerdown','pointermove']) canvas.addEventListener(type, event => {
        if (!event.isPrimary || (event.pointerType !== 'touch' && event.pointerType !== 'pen')) return;
        const box = canvas.getBoundingClientRect();
        x = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
        y = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height));
    }, {passive:true});
    return function rightClick() {
        const box = canvas.getBoundingClientRect();
        if (stage.hidden || !box.width || !box.height) return;
        const at = {bubbles:true, cancelable:true, view:window,
            clientX:box.left + Math.min(box.width - 1, x * box.width),
            clientY:box.top + Math.min(box.height - 1, y * box.height)};
        canvas.dispatchEvent(new MouseEvent('mousemove', at));
        canvas.dispatchEvent(new MouseEvent('mousedown', {...at, button:2, buttons:2}));
        canvas.dispatchEvent(new MouseEvent('mouseup', {...at, button:2, buttons:0}));
    };
}
