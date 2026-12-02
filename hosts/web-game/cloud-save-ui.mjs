import { cloudRequest, finishCloudSync, prepareCloudRestore, prepareCloudSync, saveDifferences } from './cloud-save-client.mjs';
import { cloudSaveText } from './cloud-save-text.mjs';

const errorLabels = {
    'unavailable':'unavailable', 'not-configured':'unavailable', 'invalid-credentials':'credentials',
    'username-taken':'taken', 'invalid-username':'badName', 'invalid-password':'badPassword',
    'quota':'limit', 'history-limit':'historyLimit', 'head-changed':'changed', 'missing-blob':'changed', 'request-id-used':'changed',
    'save-changed':'changed', 'local-changes':'localChanges', 'invalid-save':'invalidSave', 'save-limit':'snapshotLimit',
    'rate-limited':'limited', 'unauthorized':'session', 'account-changed':'session',
    'setup-required':'session', 'reset-required':'session'
};
const authSteps = { 'signed-out':'login', setup:'setup', reset:'reset' };
const pathLabel = path => path.replace(/^Documents\/Leaf\//, '');

export function installCloudSaveUI(getRoot, perform, cloudAuto) {
    const get = id => document.getElementById('cloud-' + id);
    const panel = get('panel');
    if (!panel) return { open() {}, close() {}, busy() {} };
    const form = get('credentials'), username = get('username'), password = get('password');
    const feedback = get('feedback'), accountPanel = get('account'), review = get('review'), apply = get('apply');
    const historyButton = get('history'), versions = get('versions'), versionList = get('version-list');
    const changes = get('changes'), meter = get('meter'), usage = get('usage');
    const autoToggle = get('auto-enabled'), autoStatus = get('auto-status');
    const text = cloudSaveText;
    let account, repository, plan, generation = 0, blocked = false;
    let choices = new Map();
    let latestAutomatic;

    function setAutomaticState(state = latestAutomatic) {
        latestAutomatic = state;
        if (!state || !autoToggle?.checked || account?.state !== 'ready' || state.owner !== account.userId) {
            if (autoStatus) autoStatus.hidden = true;
            return;
        }
        if (state.repository) quota(state.repository);
        const labels = {uploading:'autoUploading', pending:'autoPending', review:'autoReview', full:'limit', storage:'autoStorage'};
        const key = labels[state.phase];
        autoStatus.hidden = !key;
        autoStatus.textContent = key ? text()[key].replace('{count}', String(state.pending)) : '';
    }
    cloudAuto?.observe(setAutomaticState);
    autoToggle?.addEventListener('change', () => {
        if (account?.state === 'ready') cloudAuto?.setEnabled(account.userId,autoToggle.checked);
        setAutomaticState();
    });

    function report(key, error = false) {
        feedback.textContent = key ? text()[key] : '';
        feedback.toggleAttribute('data-error', error);
    }

    function busy(value) {
        blocked = value;
        for (const control of panel.querySelectorAll('button, input')) control.disabled = value;
        for (const link of form.querySelectorAll('a')) {
            link.toggleAttribute('inert', value);
        }
        apply.disabled = value || choices.size !== (plan?.conflicts.length ?? 0);
        get('sync').disabled = value || !!plan;
        get('history').disabled = value || !!plan;
        get('prune').disabled = value || !!plan;
    }

    function clearPlan() {
        plan = undefined;
        choices = new Map();
        review.hidden = true;
        changes.replaceChildren();
        busy(blocked);
    }

    function clearHistory() {
        versions.hidden = true;
        historyButton.setAttribute('aria-expanded', 'false');
        versionList.replaceChildren();
    }

    function quota(value) {
        repository = value;
        const number = new Intl.NumberFormat(document.documentElement.lang, {maximumFractionDigits:2});
        const format = bytes => number.format(bytes / (1024 * 1024));
        meter.max = value.limit;
        meter.value = value.used;
        usage.textContent = `${format(value.used)} / ${format(value.limit)} MiB`;
    }

    function showAccount(session, focus = false) {
        account = session;
        cloudAuto?.account(session);
        if (autoToggle) {
            get('auto-control').hidden = !cloudAuto;
            autoToggle.checked = !!cloudAuto && session.state === 'ready' && cloudAuto.enabled(session.userId);
            setAutomaticState();
        }
        form.reset();
        clearHistory();
        clearPlan();
        const step = authSteps[session.state];
        form.hidden = !step;
        accountPanel.hidden = session.state !== 'ready';
        if (!step) {
            get('user').textContent = session.username ?? '';
            return;
        }
        const setting = step !== 'login';
        const reset = step === 'reset';
        get('username-label').hidden = reset;
        username.required = !reset;
        username.value = session.username ?? '';
        password.autocomplete = setting ? 'new-password' : 'current-password';
        password.setAttribute('aria-describedby', 'cloud-password-hint');
        get('password-hint').hidden = !setting;
        get('password-hint').textContent = reset ? `${text().resetHint.replace('{name}', session.username)} ${text().passwordHint}` :
            (setting ? `${text().setupHint} ${text().passwordHint}` : text().passwordHint);
        get('auth-submit').textContent = text()[step];
        get('github').hidden = get('forgot').hidden = setting;
        get('auth-cancel').hidden = !setting;
        if (focus && setting) (reset ? password : username).focus();
    }

    function withAccount() {
        return {account:account.userId};
    }

    async function refreshRepository() {
        quota(await cloudRequest('/repository', withAccount()));
    }

    function errorKey(error) {
        return errorLabels[error.code] ?? (error.code?.startsWith('oauth-') ? 'authError' : 'retry');
    }

    function run(action) {
        void perform(async () => {
            report('busy');
            try {
                if (cloudAuto) await cloudAuto.exclusive(action);
                else await action();
                if (feedback.textContent === text().busy) report('');
            } catch (error) {
                if (errorKey(error) === 'session') {
                    showAccount({state:'signed-out'});
                } else if (errorKey(error) === 'changed') {
                    clearPlan();
                } else if (errorKey(error) === 'limit' && account?.state === 'ready') {
                    await refreshRepository().catch(() => {});
                }
                if (error.code === 'restore-failed') throw error;
                report(errorKey(error), true);
            }
        });
    }

    async function open(githubError) {
        const current = ++generation;
        for (const node of panel.querySelectorAll('[data-cloud]')) node.textContent = text()[node.dataset.cloud];
        form.hidden = accountPanel.hidden = panel.hidden = true;
        report('');
        try {
            const session = await cloudRequest('/auth/session');
            if (current !== generation) return;
            panel.hidden = false;
            showAccount(session, true);
            if (session.state === 'ready') {
                const status = await cloudRequest('/repository', {account:session.userId});
                if (current === generation && account === session) quota(status);
            }
            if (current === generation && githubError) report('authError', true);
        } catch (error) {
            if (current !== generation) return;
            panel.hidden = false;
            report(errorKey(error), true);
        }
    }

    function close() {
        generation++;
        form.reset();
        clearHistory();
        clearPlan();
        panel.hidden = true;
    }

    async function signOut() {
        showAccount(await cloudRequest('/auth/logout', {method:'POST'}));
    }

    form.addEventListener('submit', event => {
        event.preventDefault();
        const step = authSteps[account?.state];
        if (!step || blocked) return;
        const credentials = { username:username.value, password:password.value };
        run(async () => {
            try {
                showAccount(await cloudRequest('/auth/' + step, {method:'POST',json:credentials}));
                await refreshRepository();
            } finally {
                password.value = '';
            }
        });
    });
    get('logout').addEventListener('click', () => run(signOut));
    get('auth-cancel').addEventListener('click', () => run(signOut));

    function displayPlan(candidate) {
        clearHistory();
        clearPlan();
        plan = candidate;
        const copy = text();
        const title = plan.restore ? 'restoreTitle' : plan.conflicts.length ? 'mergeTitle' :
            plan.removing ? 'deleteTitle' : 'verifyTitle';
        get('review-title').textContent = copy[title];
        const notes = [];
        if (plan.first && plan.confirm) notes.push(copy.firstHint.replace('{name}', account.username));
        if (plan.conflicts.length) notes.push(copy.conflictHint);
        if (plan.restore) notes.push(copy.restoreHint);
        get('review-note').textContent = notes.join(' ');

        const conflictPaths = new Set(plan.conflicts.map(conflict => conflict.path));
        const download = new Map(saveDifferences(plan.local, plan.merged).map(change => [change.path, change]));
        const upload = new Map(saveDifferences(plan.remote, plan.merged).map(change => [change.path, change]));
        const paths = [...new Set([...download.keys(), ...upload.keys(), ...conflictPaths,
            ...(plan.first ? plan.local.keys() : [])])].sort();
        const conflicts = new Map(plan.conflicts.map(conflict => [conflict.path, conflict]));
        for (const path of paths) {
            const item = document.createElement('li');
            const name = document.createElement('span');
            name.textContent = pathLabel(path);
            const conflict = conflicts.get(path);
            if (conflict) {
                const group = document.createElement('fieldset');
                const title = document.createElement('legend');
                title.textContent = name.textContent;
                group.append(title);
                for (const side of ['local','remote']) {
                    const label = document.createElement('label'), input = document.createElement('input');
                    input.type = 'radio';
                    input.name = path;
                    input.value = side;
                    input.addEventListener('change', () => { choices.set(path, side); busy(blocked); });
                    label.append(input, ' ', copy[side], conflict[side] ? '' : ` (${copy.missing})`);
                    group.append(label);
                }
                item.append(group);
            } else {
                const status = document.createElement('span');
                const incoming = download.get(path);
                status.className = 'save-badge';
                const outgoing = upload.get(path);
                status.textContent = copy[incoming ? (incoming.after ? (incoming.before ? 'applyCloud' : 'add') : 'remove') :
                    (outgoing ? (outgoing.after ? 'upload' : 'removeCloud') : 'same')];
                item.append(name, status);
            }
            changes.append(item);
        }
        review.hidden = false;
        requestAnimationFrame(() => { if (!review.hidden) get('cancel').focus(); });
    }

    async function sync(candidate) {
        if (cloudAuto && candidate.restore) await cloudAuto.requireEmptyQueue(account.userId);
        if (cloudAuto) await cloudAuto.archiveForManual(getRoot(),account.userId,candidate);
        quota(await finishCloudSync(getRoot(), account.userId, candidate, choices));
        if (cloudAuto) await cloudAuto.manualFinished(account.userId,candidate.deferred);
        clearPlan();
        report(candidate.restore ? 'restored' : 'synced');
    }

    get('sync').addEventListener('click', () => run(async () => {
        const deferred = await cloudAuto?.flushForManual(getRoot(),account.userId);
        await refreshRepository();
        const candidate = await prepareCloudSync(getRoot(), account.userId, repository);
        candidate.deferred = deferred;
        const reviewing = new Set(candidate.conflicts.map(item => item.path));
        for (const {path} of deferred ?? []) {
            const local = candidate.local.get(path) ?? null;
            const remote = candidate.remote.get(path) ?? null;
            if (reviewing.has(path) || local?.hash === remote?.hash) continue;
            reviewing.add(path);
            candidate.merged.delete(path);
            candidate.conflicts.push({path,local,remote});
        }
        if (candidate.confirm || candidate.conflicts.length) displayPlan(candidate);
        else await sync(candidate);
    }));
    apply.addEventListener('click', () => { if (plan) run(() => sync(plan)); });
    get('cancel').addEventListener('click', () => { clearPlan(); get('sync').focus(); });

    async function showHistory() {
        const {commits} = await cloudRequest('/history', withAccount());
        versionList.replaceChildren();
        const copy = text();
        get('prune').hidden = commits.length <= (repository.head ? 1 : 0);
        const date = new Intl.DateTimeFormat(document.documentElement.lang, {dateStyle:'medium',timeStyle:'short'});
        for (const version of commits) {
            const item = document.createElement('li'), name = document.createElement('span');
            name.textContent = `${date.format(new Date(version.createdAt))} · ${copy.slots.replace('{count}', version.count)}`;
            item.append(name);
            if (version.id === repository.head?.id) {
                const badge = document.createElement('span');
                badge.className = 'save-badge';
                badge.textContent = copy.current;
                item.append(badge);
            } else {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'frost-control';
                button.textContent = copy.restore;
                button.addEventListener('click', () => run(async () => {
                    await cloudAuto?.requireEmptyQueue(account.userId);
                    await refreshRepository();
                    const restored = await cloudRequest('/commits/' + version.id, withAccount());
                    displayPlan(await prepareCloudRestore(getRoot(), account.userId, repository, restored));
                }));
                item.append(button);
            }
            versionList.append(item);
        }
        if (!commits.length) {
            const item = document.createElement('li');
            item.textContent = copy.emptyHistory;
            versionList.append(item);
        }
        versions.hidden = false;
        historyButton.setAttribute('aria-expanded', 'true');
    }

    historyButton.addEventListener('click', () => {
        if (!versions.hidden) clearHistory();
        else run(async () => { await refreshRepository(); await showHistory(); });
    });
    get('prune').addEventListener('click', () => {
        if (!window.confirm(text().pruneConfirm)) return;
        run(async () => {
            await cloudRequest('/history', {...withAccount(), method:'DELETE'});
            await refreshRepository();
            await showHistory();
            report('cleared');
            if (cloudAuto) await cloudAuto.manualFinished(account.userId);
        });
    });
    return {open, close, busy};
}
