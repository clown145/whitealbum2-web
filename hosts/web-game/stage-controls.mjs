import { installGameViewport } from './game-viewport.mjs';

export function installStageControls(stage, canvas, getCopy, requestClose) {
    const byId = id => document.getElementById(id);
    const gameRightClick = installGameViewport(stage, canvas);
    const dock = byId('menu-dock'), panel = byId('menu-panel'), toggle = byId('menu-toggle');
    const dismiss = byId('menu-dismiss');
    const rightClickButton = byId('touch-secondary');
    const fullscreenButton = byId('toggle-fullscreen'), portraitHint = byId('portrait-hint');
    const muteButton = byId('toggle-mute');
    const muteBackground = byId('mute-background');
    const mutePreference = 'wa2-muted', backgroundPreference = 'wa2-mute-background';
    let muted = false;
    try {
        muted = localStorage.getItem(mutePreference) === '1';
        muteBackground.checked = localStorage.getItem(backgroundPreference) === '1';
    } catch { /* Optional preferences. */ }
    muteButton.setAttribute('aria-pressed', String(muted));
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
        const copy = getCopy();
        fullscreenButton.hidden = !supported;
        const label = copy[fullscreen ? 'exitFullscreen' : 'enterFullscreen'];
        byId('fullscreen-label').textContent = label;
        fullscreenButton.title = label;
        portraitHint.textContent = supported ? copy.portraitFullscreenHint : copy.portraitMenuHint;
        portraitHint.hidden = fullscreen;
    }
    const submenuOpen = () => panel.querySelector('details[open]') !== null;
    function closeAfterLeave() {
        if (!panel.hidden && menuInput === 'mouse' && !closeTimer && !submenuOpen()) {
            closeTimer = setTimeout(() => {
                closeTimer = undefined;
                if (!submenuOpen()) closeMenu();
            }, 180);
        }
    }
    document.addEventListener('pointermove', event => {
        if (stage.hidden || document.querySelector('dialog[open]') || event.pointerType !== 'mouse') return;
        if (event.clientY <= 20 || dock.contains(event.target)) {
            if (panel.hidden) openMenu('mouse');
            else cancelClose();
        } else closeAfterLeave();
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
        if (event.detail === 0) openMenuFromKeyboard();
        else openMenu('touch');
    });
    function openMenuFromKeyboard() {
        openMenu('keyboard');
        const controls = panel.querySelectorAll('summary,button:not(:disabled),input:not(:disabled)');
        const first = Array.from(controls).find(control => control.getClientRects().length);
        first?.focus({preventScroll:true});
    }
    document.addEventListener('pointerdown', event => {
        if (panel.hidden) return;
        if (menuInput === 'native' && panel.contains(event.target) && ['touch','pen'].includes(event.pointerType)) openMenu('touch');
        else if (event.target !== dismiss && !dock.contains(event.target)) closeMenu(false);
    }, { capture: true });
    dismiss.addEventListener('click', () => closeMenu(true));
    rightClickButton.addEventListener('click', () => { closeMenu(true); gameRightClick(); });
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
            openMenuFromKeyboard();
        } else if (event.key === 'Escape' && !panel.hidden) {
            event.preventDefault(); event.stopPropagation(); closeMenu(true);
        } else if (dock.contains(event.target)) menuInput = 'keyboard';
    }, { capture: true });
    byId('open-settings').addEventListener('click', () => {
        closeMenu(true);
        // The original window procedure owns exit confirmation and save writes.
        requestClose();
    });

    function handleMenuBar(detail) {
        if (detail === 'show' && panel.hidden && !stage.hidden && !document.querySelector('dialog[open]')) openMenu('native');
        if (detail === 'hide' && !panel.hidden && menuInput === 'native') closeMenu();
    }

    function bindSession(windowMenu, output, resumeAudio, signal) {
        const updateMute = () => output.setMuted(muted || (muteBackground.checked && document.hidden));
        muteButton.addEventListener('click', () => {
            muted = !muted;
            muteButton.setAttribute('aria-pressed', String(muted));
            updateMute();
            if (!muted) resumeAudio();
            try { localStorage.setItem(mutePreference, muted ? '1' : '0'); } catch { /* Optional preference. */ }
            if (menuInput === 'touch') closeMenu(true);
        }, {signal});
        muteBackground.addEventListener('change', () => {
            updateMute();
            try { localStorage.setItem(backgroundPreference, muteBackground.checked ? '1' : '0'); } catch { /* Optional preference. */ }
            if (menuInput === 'touch') closeMenu(true);
        }, {signal});
        fullscreenButton.addEventListener('click', () => {
            closeMenu(true);
            windowMenu.toggle();
        }, {signal});
        return updateMute;
    }

    function setRightClickReady(ready) { rightClickButton.disabled = !ready; }

    return { closeMenu, renderFullscreen, handleMenuBar, bindSession, setRightClickReady };
}
