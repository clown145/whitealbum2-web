import { languageNames } from './launcher-text.mjs';

export function installLanguagePicker(button, list, valueLabel, onCommit) {
    const picker = button.closest('.language-picker');
    const doc = button.ownerDocument, win = doc.defaultView;
    let options = [], active = -1, prefix = '', lastTyped = 0;

    function close() {
        list.hidden = true;
        list.style.removeProperty('max-height');
        delete picker.dataset.side;
        button.setAttribute('aria-expanded', 'false');
        button.removeAttribute('aria-activedescendant');
        options[active]?.removeAttribute('data-active');
        active = -1;
        prefix = '';
    }

    function keepActiveVisible() {
        if (active < 0) return;
        // Scroll the list itself. scrollIntoView may shift the entire launcher.
        const item = options[active].getBoundingClientRect(), bounds = list.getBoundingClientRect();
        const top = bounds.top + list.clientTop, bottom = top + list.clientHeight;
        if (item.top < top) list.scrollTop += item.top - top;
        else if (item.bottom > bottom) list.scrollTop += item.bottom - bottom;
    }

    function place() {
        if (list.hidden) return;
        const trigger = button.getBoundingClientRect(), viewport = win.visualViewport;
        const top = viewport?.offsetTop ?? 0;
        const bottom = top + (viewport?.height ?? doc.documentElement.clientHeight);
        const above = Math.max(0, trigger.top - top - 12);
        const below = Math.max(0, bottom - trigger.bottom - 12);
        const height = list.scrollHeight + list.offsetHeight - list.clientHeight;
        const useBelow = above < height && below > above;
        picker.dataset.side = useBelow ? 'below' : 'above';
        list.style.maxHeight = Math.floor(useBelow ? below : above) + 'px';
        keepActiveVisible();
    }

    function highlight(index) {
        options[active]?.removeAttribute('data-active');
        active = index;
        const option = options[active];
        option.setAttribute('data-active', '');
        button.setAttribute('aria-activedescendant', option.id);
        keepActiveVisible();
    }

    function open() {
        if (button.matches(':disabled') || !options.length) return false;
        if (list.hidden) {
            list.hidden = false;
            button.setAttribute('aria-expanded', 'true');
            button.focus({preventScroll:true});
            place();
            highlight(Math.max(0, options.findIndex(option => option.dataset.value === button.value)));
        }
        return true;
    }

    function select(tag) {
        button.value = tag;
        valueLabel.textContent = languageNames[tag];
        valueLabel.lang = tag;
        for (const option of options)
            option.setAttribute('aria-selected', String(option.dataset.value === tag));
    }

    function commit(option) {
        if (button.matches(':disabled') || list.hidden) return;
        const tag = option.dataset.value;
        select(tag);
        close();
        button.focus({preventScroll:true});
        onCommit(tag);
    }

    function typeAhead(key) {
        const now = win.performance.now();
        const letter = key.normalize('NFKC').toLowerCase();
        const continuing = now - lastTyped < 700 && prefix && prefix !== letter;
        prefix = continuing ? prefix + letter : letter;
        lastTyped = now;
        // Repeated single letters cycle. Additional letters refine the match
        // from the active item. Both the endonym and the locale code work.
        for (let step = 0; step < options.length; ++step) {
            const index = (active + (continuing ? 0 : 1) + step) % options.length;
            const option = options[index];
            if ([option.textContent, option.dataset.value].some(text => text.normalize('NFKC').toLowerCase().startsWith(prefix))) {
                highlight(index);
                return;
            }
        }
    }

    button.addEventListener('click', () => { if (list.hidden) open(); else close(); });
    button.addEventListener('keydown', event => {
        if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || button.matches(':disabled')) return;
        const {key} = event;
        if (key === 'Tab') { close(); return; }
        if (key === 'Escape') {
            if (!list.hidden) { event.preventDefault(); event.stopPropagation(); close(); }
            return;
        }
        if (key === 'Enter' || key === ' ') {
            event.preventDefault();
            if (!event.repeat) {
                if (list.hidden) open();
                else commit(options[active]);
            }
            return;
        }
        const arrow = key === 'ArrowDown' || key === 'ArrowUp';
        if (arrow || key === 'Home' || key === 'End') {
            event.preventDefault();
            const wasOpen = !list.hidden;
            if (!open()) return;
            prefix = '';
            if (key === 'Home') highlight(0);
            else if (key === 'End') highlight(options.length - 1);
            else if (wasOpen) highlight(Math.max(0, Math.min(options.length - 1, active + (key === 'ArrowDown' ? 1 : -1))));
        } else if (key.length === 1 && open()) {
            event.preventDefault();
            typeAhead(key);
        }
    });
    list.addEventListener('mousedown', event => { if (event.button === 0) event.preventDefault(); });
    list.addEventListener('click', event => {
        const option = event.target.closest('[role="option"]');
        if (option && list.contains(option)) commit(option);
    });
    list.addEventListener('pointermove', event => {
        if (event.pointerType !== 'mouse' || list.hidden) return;
        const index = options.indexOf(event.target.closest('[role="option"]'));
        if (index !== -1 && index !== active) highlight(index);
    });
    const outside = event => {
        if (list.hidden || picker.contains(event.target)) return;
        // Clicking an associated label forwards a click to the trigger.
        // Let that click toggle once, including when the list is already open.
        if (![...button.labels].some(label => label.contains(event.target))) close();
    };
    doc.addEventListener('pointerdown', outside, {capture:true});
    doc.addEventListener('focusin', outside);
    win.addEventListener('blur', close);
    win.addEventListener('resize', place);
    win.visualViewport?.addEventListener('resize', place);
    win.visualViewport?.addEventListener('scroll', place);
    doc.addEventListener('scroll', event => { if (event.target !== list) place(); }, {capture:true, passive:true});

    return {
        close,
        setOptions(tags, selected) {
            close();
            options = tags.map(tag => {
                const option = doc.createElement('div');
                option.id = list.id + '-' + tag;
                option.setAttribute('role', 'option');
                option.dataset.value = tag;
                option.lang = tag;
                option.textContent = languageNames[tag];
                return option;
            });
            list.replaceChildren(...options);
            button.disabled = !options.length;
            if (tags.length) select(tags.includes(selected) ? selected : tags[0]);
            else {
                button.value = '';
                valueLabel.textContent = '…';
                valueLabel.removeAttribute('lang');
            }
        }
    };
}
