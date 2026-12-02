import { acquireSaveLock } from './save-lock.mjs';
import { readCloudSaveSnapshot, recoverSaveImport, snapshotCloudSaves, validateSaveBytes } from './save-transfer.mjs';
import { archiveAutomaticSave, cloudError, cloudRequest, publishAutomaticSave, pullAutomaticCloudSaves, readCloudBinding } from './cloud-save-client.mjs';
import { createCloudSaveQueue } from './cloud-save-queue.mjs';

const cloudLock = 'wa2-cloud-save-sync-v1';
const setting = owner => 'wa2-cloud-auto-v1:' + owner;
const conflictCode = 'auto-conflict';
const identityErrors = new Set(['unauthorized', 'account-changed', 'setup-required', 'manual-sync-required', 'local-changes']);
const limits = new Set(['quota','history-limit']);

export function createAutomaticCloudSync() {
    const queue = createCloudSaveQueue();
    const listeners = new Set();
    let session, sessionEpoch = 0, playing = false, localWork, captures = Promise.resolve();
    let timer, working = false, kickAgain = false, needsScan = false, needsPull = false;
    let state = {phase:'idle', pending:0};

    function enabled(owner) {
        try { return localStorage.getItem(setting(owner)) !== 'off'; }
        catch { return true; }
    }

    function report(phase, pending = state.pending, repository) {
        state = {phase,pending,repository,owner:session?.userId};
        for (const listener of listeners) listener(state);
    }

    async function enqueue(owner,path,bytes,writtenAt) {
        const data = bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
        try { validateSaveBytes(path,data); }
        catch { return null; }
        return queue.enqueue(owner,path,data,writtenAt);
    }

    function publish(path, bytes, owner = session?.userId, root) {
        // Native publication supplies a copy, and imported files are captured
        // before the manager releases its exclusive storage lock.
        const observed = session;
        const writtenAt = Date.now();
        captures = captures.catch(() => {}).then(async () => {
            if (observed && observed.state !== 'ready') return;
            root ??= await navigator.storage?.getDirectory();
            if (!root) return;
            const binding = await readCloudBinding(root);
            owner ??= binding?.owner;
            if (!owner || !enabled(owner) || binding?.owner !== owner) return;
            if (await enqueue(owner,path,bytes,writtenAt)) wake();
        }).catch(() => report('storage'));
        return captures;
    }

    async function withinSaveLock(action) {
        if (playing) return null;
        const job = (async () => {
            const release = await acquireSaveLock('exclusive');
            if (!release) return null;
            try { return playing ? null : await action(); }
            finally { await release(); }
        })();
        localWork = job;
        try { return await job; }
        finally { if (localWork === job) localWork = undefined; }
    }

    function exclusive(action, ifAvailable = false) {
        if (!navigator.locks?.request) return ifAvailable ? null : action();
        return navigator.locks.request(cloudLock, {ifAvailable}, lock => lock ? action() : null);
    }

    async function scan(root, owner) {
        return withinSaveLock(async () => {
            await recoverSaveImport(root);
            const binding = await readCloudBinding(root);
            if (binding?.owner !== owner || binding.pending) return true;
            const base = new Map(binding.entries.map(entry => [entry.path,entry.hash]));
            const staged = new Map((await queue.list(owner)).map(item => [item.path,item.hash]));
            for (const {path,file,hash} of (await snapshotCloudSaves(root)).values()) {
                if (hash !== (staged.get(path) ?? base.get(path))) await enqueue(owner,path,file,file.lastModified || Date.now());
            }
            return true;
        });
    }

    async function drain(root, owner, available = () => true) {
        const conflicts = new Set();
        const deferred = [];
        let repository;
        const jobs = await queue.list(owner);
        const marker = (await readCloudBinding(root))?.pending;
        const awaiting = marker?.mode === 'automatic' ? jobs.findIndex(item => item.id === marker.id) : -1;
        if (awaiting > 0) jobs.unshift(...jobs.splice(awaiting,1));
        for (const entry of jobs) {
            if (!available()) break;
            if (conflicts.has(entry.path)) {
                deferred.push({id:entry.id,hash:entry.hash,path:entry.path});
                continue;
            }
            if (entry.dueAt > Date.now()) continue;
            const job = await queue.claim(owner,entry.id);
            if (!job) continue;
            try {
                repository = await publishAutomaticSave(root,owner,job);
                await queue.acknowledge(owner,job.id);
            } catch (error) {
                if (error.code !== conflictCode) throw error;
                conflicts.add(job.path);
                deferred.push({id:job.id,hash:job.hash,path:job.path});
                if (job.id === marker?.id) {
                    const later = jobs.filter(item => item.path === job.path && item.id !== job.id);
                    deferred.push(...later.map(({id,hash,path}) => ({id,hash,path})));
                    break;
                }
            }
        }
        const remaining = await queue.list(owner);
        const unfinished = awaiting >= 0 && remaining.some(item => item.id === marker.id);
        return {remaining, deferred, conflicts, repository, unfinished};
    }

    function handle(error) {
        if (limits.has(error.code)) return report('full');
        if (identityErrors.has(error.code)) return report('review');
        if (error.code === 'restore-failed') return report('storage');
        report('pending');
        schedule(15000);
    }

    async function automatic() {
        const owner = session?.userId;
        if (!owner || !enabled(owner) || !navigator.locks?.request || !navigator.storage?.getDirectory) return;
        const result = await exclusive(async () => {
            if (owner !== session?.userId || !enabled(owner)) return true;
            await captures;
            const root = await navigator.storage.getDirectory();
            if (needsScan && !playing && await scan(root,owner)) needsScan = false;
            const before = await queue.list(owner);
            if (before.some(item => item.dueAt <= Date.now())) report('uploading',before.length);
            const available = () => owner === session?.userId && enabled(owner);
            const result = await drain(root,owner,available);
            if (!available()) return true;
            const {remaining,conflicts,unfinished} = result;
            let repository = result.repository;
            let review = conflicts.size > 0;
            if (needsPull && !playing && !unfinished) {
                const pulled = await pullAutomaticCloudSaves(root,owner,cloudRequest,
                    () => !playing && available(),action => withinSaveLock(async () => {
                        await recoverSaveImport(root);
                        return action();
                    }),new Set(remaining.map(item => item.path)));
                if (pulled) {
                    repository = pulled;
                    needsPull = false;
                    review ||= pulled.conflicts.length > 0;
                }
            }
            if (owner === session?.userId) report(review ? 'review' : remaining.length ? 'pending' : 'idle', remaining.length, repository);
            const next = Math.min(...remaining.filter(item => !conflicts.has(item.path)).map(item => item.dueAt));
            if (!unfinished && next !== Infinity) schedule(Math.max(0,next-Date.now()));
            return true;
        }, true);
        if (result === null) schedule(1000);
    }

    function schedule(delay) {
        clearTimeout(timer);
        timer = setTimeout(() => {
            if (working) { kickAgain = true; return; }
            working = true;
            void automatic().catch(handle).finally(() => {
                working = false;
                if (kickAgain) { kickAgain = false; schedule(0); }
            });
        }, delay);
    }

    function wake({checkLocal = false, checkCloud = false} = {}) {
        needsScan ||= checkLocal;
        needsPull ||= checkCloud;
        schedule(0);
    }

    function account(next) {
        if (session?.state === next?.state && session?.userId === next?.userId) return;
        ++sessionEpoch;
        session = next;
        report('idle',0);
        if (next?.state === 'ready') wake({checkLocal:true,checkCloud:true});
    }

    async function refresh() {
        const epoch = sessionEpoch;
        try {
            const next = await cloudRequest('/auth/session');
            if (epoch === sessionEpoch) account(next);
        } catch { /* Offline publication can still enqueue for the bound browser. */ }
    }

    function start() {
        if (!navigator.storage?.getDirectory || !navigator.locks?.request) return;
        void refresh();
        window.addEventListener('online', () => { void refresh(); wake({checkLocal:true,checkCloud:true}); });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) { void refresh(); wake({checkLocal:true,checkCloud:true}); }
        });
    }

    return {
        start, account, enabled, publish, exclusive,
        capturesEnabled() {
            return session?.state === 'ready' ? enabled(session.userId) : !session;
        },
        setEnabled(owner,value) {
            try { localStorage.setItem(setting(owner),value ? 'on' : 'off'); }
            catch { return; }
            if (value) wake({checkLocal:true,checkCloud:true});
            else report('idle',0);
        },
        observe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
        gameStarting() { playing = true; },
        async waitForLocalWork() { await localWork?.catch(() => {}); },
        gameStartFailed() { playing = false; wake({checkLocal:true,checkCloud:true}); },
        managerClosed() { wake({checkLocal:true,checkCloud:true}); },
        async normalExit() {
            await captures;
            const root = await navigator.storage?.getDirectory();
            const owner = session?.userId ?? (!session && root ? (await readCloudBinding(root))?.owner : null);
            if (owner && enabled(owner)) await queue.expedite(owner);
        },
        async imported(root,paths) {
            for (const path of paths) {
                const snapshot = await readCloudSaveSnapshot(root,path);
                if (snapshot) await publish(path,snapshot.file,session?.userId,root);
            }
        },
        async flushForManual(root,owner) {
            await captures;
            await queue.expedite(owner);
            try { return (await drain(root,owner)).deferred; }
            catch (error) {
                if (error.code !== 'manual-sync-required') throw error;
                return [];
            }
        },
        async archiveForManual(root,owner,candidate) {
            if (!candidate.deferred?.length) return;
            const selected = new Map(candidate.deferred.map(({id,hash}) => [id,hash]));
            const head = candidate.repository.head?.id ?? null;
            for (const item of await queue.list(owner)) {
                if (selected.get(item.id) === item.hash) await archiveAutomaticSave(root,owner,item,head);
            }
        },
        async requireEmptyQueue(owner) {
            await captures;
            if ((await queue.list(owner)).length) throw cloudError('local-changes');
        },
        async manualFinished(owner,deferred) {
            if (deferred?.length) await queue.discard(owner,deferred);
            wake({checkCloud:true});
        }
    };
}
