import { acquireSaveLock } from './save-lock.mjs';
import { installCloudSaveUI } from './cloud-save-ui.mjs';

const errorText = new Map([
    ['invalid-save', 'invalidSave'], ['unsupported-zip', 'invalidZip'], ['unsafe-path', 'badPath'],
    ['duplicate-save', 'duplicateSave'], ['save-limit', 'saveLimit'], ['no-saves', 'invalidSave'],
    ['save-changed', 'savesChanged'], ['restore-failed', 'restoreFailed'],
    ['NotSupportedError', 'transferUnavailable'], ['QuotaExceededError', 'storageFull']
]);

export function installSaveManager(getText, cloudAuto) {
    const byId = id => document.getElementById(id);
    const open = byId('manage-saves'), dialog = byId('save-manager'), close = byId('close-saves');
    const actions = byId('save-actions'), review = byId('save-review'), feedback = byId('save-feedback');
    const choose = byId('choose-saves'), files = byId('save-files'), download = byId('export-saves');
    const apply = byId('apply-import'), cancel = byId('cancel-import'), paths = byId('save-paths');
    const link = byId('backup-link'), dropzone = byId('save-dropzone');
    let release, transfer, root, plan, working = false;
    let dragDepth = 0;
    const cloud = installCloudSaveUI(() => root, perform, cloudAuto);

    function clearDrag() {
        dragDepth = 0;
        dropzone.removeAttribute('data-dragging');
    }

    function controls() {
        const disabled = working || !root;
        choose.disabled = download.disabled = apply.disabled = disabled;
        cancel.disabled = close.disabled = working;
        cloud.busy(disabled);
        dialog.setAttribute('aria-busy', String(working));
        if (disabled) clearDrag();
    }
    function clearReview() {
        clearDrag();
        plan = undefined;
        files.value = '';
        paths.replaceChildren();
        review.hidden = true;
        actions.hidden = false;
    }
    function clearDownload() {
        if (link.hasAttribute('href')) {
            URL.revokeObjectURL(link.href);
            link.removeAttribute('href');
        }
        link.hidden = true;
    }
    function report(key, count, error = false) {
        const message = key ? getText()[key] : '';
        feedback.textContent = count === undefined ? message : message.replace('{count}', String(count));
        feedback.toggleAttribute('data-error', error);
    }
    async function perform(task) {
        if (working) return;
        working = true;
        controls();
        try {
            await task();
        } catch (error) {
            const key = errorText.get(error.code) || errorText.get(error.name) || 'transferFailed';
            clearReview();
            report(key, undefined, true);
            if (error.path) feedback.append(' ', error.path);
            if (error.code === 'restore-failed') root = undefined;
            console.warn('Save transfer:', error.name, error.code);
        } finally {
            working = false;
            controls();
        }
    }

    function openManager(githubError) {
        if (dialog.open || working) return;
        clearReview();
        clearDownload();
        report('');
        dialog.showModal();
        void perform(async () => {
            if (!navigator.storage?.getDirectory) throw new DOMException('', 'NotSupportedError');
            release = await acquireSaveLock('exclusive');
            if (!release) return report('transferBusy', undefined, true);
            transfer = await import('./save-transfer.mjs');
            const storage = await navigator.storage.getDirectory();
            await transfer.recoverSaveImport(storage);
            root = storage;
        }).then(() => { if (root && dialog.open) void cloud.open(githubError); });
    }
    open.addEventListener('click', () => openManager());
    open.disabled = false;
    close.addEventListener('click', () => { if (!working) dialog.close(); });
    dialog.addEventListener('cancel', event => { if (working) event.preventDefault(); });
    dialog.addEventListener('close', () => {
        cloud.close();
        clearReview();
        clearDownload();
        root = undefined;
        const released = release?.();
        release = undefined;
        if (cloudAuto) void Promise.resolve(released).then(() => cloudAuto.managerClosed()).catch(() => {});
        // The close event can arrive after the player has focused another launcher control.
        const active = document.activeElement;
        if (!open.matches(':disabled') && (active === document.body || dialog.contains(active))) {
            open.focus({preventScroll:true});
        }
    });

    choose.addEventListener('click', () => files.click());
    function reviewFiles(selected) {
        if (working || !root || !dialog.open || actions.hidden || !selected.length) return;
        void perform(async () => {
            clearDownload();
            report('checkingSaves');
            plan = await transfer.prepareSaveImport(root, selected);
            const existing = new Set(plan.overwrites);
            const copy = getText();
            byId('save-summary').textContent = copy.saveSummary.replace('{count}', plan.paths.length)
                .replace('{overwrites}', existing.size);
            for (const path of plan.paths) {
                const item = document.createElement('li'), name = document.createElement('span'), state = document.createElement('span');
                name.textContent = path.replace(/^Documents\/Leaf\//i, '');
                const replace = existing.has(path);
                state.className = 'save-badge';
                state.toggleAttribute('data-replace', replace);
                state.textContent = replace ? copy.existingSave : copy.newSave;
                item.append(name, state);
                paths.append(item);
            }
            apply.textContent = existing.size ? copy.replaceImport : copy.doImport;
            actions.hidden = true;
            review.hidden = false;
            report('');
        }).then(() => { if (plan) cancel.focus(); });
    }
    files.addEventListener('change', () => reviewFiles(Array.from(files.files)));
    const draggingFiles = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
    dropzone.addEventListener('dragenter', event => {
        if (!draggingFiles(event) || choose.disabled) return;
        event.preventDefault();
        dragDepth++;
        dropzone.setAttribute('data-dragging', '');
    });
    dropzone.addEventListener('dragleave', () => {
        if (dragDepth && --dragDepth === 0) clearDrag();
    });
    dialog.addEventListener('dragover', event => {
        if (!draggingFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = dropzone.contains(event.target) && !choose.disabled && !actions.hidden ? 'copy' : 'none';
    });
    dialog.addEventListener('drop', event => {
        const dropped = Array.from(event.dataTransfer?.files ?? []);
        clearDrag();
        if (!dropped.length) return;
        event.preventDefault();
        if (dropzone.contains(event.target)) reviewFiles(dropped);
    });
    cancel.addEventListener('click', () => { clearReview(); report(''); choose.focus(); });
    apply.addEventListener('click', () => {
        if (!plan || !root) return;
        void perform(async () => {
            const count = plan.paths.length;
            const imported = plan.paths;
            report('writingSaves');
            await plan.apply();
            clearReview();
            report('importedSaves', count);
            if (cloudAuto) await cloudAuto.imported(root, imported).catch(() => {});
        }).then(() => choose.focus());
    });
    download.addEventListener('click', () => {
        if (!root) return;
        void perform(async () => {
            clearDownload();
            report('packingSaves');
            const {blob, count} = await transfer.exportSaveBackup(root);
            if (!blob) return report('emptySaves');
            link.href = URL.createObjectURL(blob);
            link.download = 'WHITE-ALBUM2-saves-' + new Date().toISOString().slice(0, 10) + '.zip';
            link.hidden = false;
            link.click();
            report('exportedSaves', count);
        });
    });
    const returnUrl = new URL(location.href);
    if (returnUrl.searchParams.get('cloud-save') === '1') {
        const githubError = returnUrl.searchParams.has('cloud-error');
        returnUrl.searchParams.delete('cloud-save');
        returnUrl.searchParams.delete('cloud-error');
        history.replaceState(history.state, '', returnUrl);
        openManager(githubError);
    }
}
