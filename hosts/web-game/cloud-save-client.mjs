import { applyCloudSaveChanges, cloudSaveBindingFile, maxCloudSaveBindingSize, snapshotCloudSaves, validateSaveBytes } from './save-transfer.mjs';
import { mergeCloudSaves } from './cloud-save-merge.mjs';
import { maxSaveSize, maxTransferSize } from './save-zip.mjs';

export const cloudEndpoint = '/api/cloud-save/v1';
const byPath = entries => new Map(entries.map(entry => [entry.path, entry]));
const fileHash = entry => entry?.hash ?? null;
const manifest = entries => [...entries.values()].map(({path,hash,size}) => ({path,hash,size}));
const hashPattern = /^[0-9a-f]{64}$/;
const commitPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function cloudError(code) {
    return Object.assign(new Error(code), {code});
}

export async function cloudRequest(path, { method = 'GET', account, json, body, headers, raw = false,
    signal = AbortSignal.timeout(45000) } = {}) {
    const requestHeaders = new Headers(headers);
    if (account) requestHeaders.set('X-WA2-Cloud-Account', account);
    if (json !== undefined) {
        requestHeaders.set('Content-Type', 'application/json');
        body = JSON.stringify(json);
    }
    const response = await fetch(cloudEndpoint + path, {
        method, headers: requestHeaders, body, cache: 'no-store', credentials: 'same-origin',
        redirect: 'error', signal
    });
    if (method === 'HEAD' && response.status === 404) return false;
    if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw cloudError(error?.error ?? (response.status === 404 ? 'unavailable' : 'cloud-failed'));
    }
    if (method === 'HEAD') return true;
    return raw ? response : response.status === 204 ? null : response.json();
}

export async function readCloudBinding(root) {
    try {
        const file = await (await root.getFileHandle(cloudSaveBindingFile)).getFile();
        if (!file.size) return null;
        if (file.size > maxCloudSaveBindingSize) throw cloudError('local-state');
        const saved = JSON.parse(await file.text());
        if (typeof saved.owner !== 'string' || !Array.isArray(saved.entries)) throw cloudError('local-state');
        return saved;
    } catch (error) {
        if (error.name === 'NotFoundError') return null;
        if (error instanceof SyntaxError) throw cloudError('local-state');
        throw error;
    }
}

async function writeCloudBinding(root, binding) {
    const bytes = new TextEncoder().encode(JSON.stringify(binding));
    if (bytes.length > maxCloudSaveBindingSize) throw cloudError('save-limit');
    const file = await root.getFileHandle(cloudSaveBindingFile, {create:true});
    const writer = await file.createWritable();
    try {
        await writer.write(bytes);
        await writer.close();
    } catch (error) {
        try { await writer.abort(); } catch { /* The stream may already be closed. */ }
        throw error;
    }
}

function hex(bytes) {
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function saveHash(bytes) {
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

export function saveDifferences(current, next) {
    return [...new Set([...current.keys(), ...next.keys()])].sort()
        .filter(path => fileHash(current.get(path)) !== fileHash(next.get(path)))
        .map(path => ({path, before:current.get(path) ?? null, after:next.get(path) ?? null}));
}

export async function prepareCloudSync(root, owner, repository, request = cloudRequest) {
    const local = await snapshotCloudSaves(root);
    const binding = await readCloudBinding(root);
    const owned = binding?.owner === owner;
    let first = !owned, baseEntries = owned ? binding.entries : [];
    if (owned && binding.pending) {
        try {
            await request('/commits/' + binding.pending.id, {account:owner});
            // The browser had submitted these local bytes but did not finish
            // applying the commit. Use them as the baseline for local edits.
            baseEntries = binding.pending.local;
        } catch (error) {
            if (error.code !== 'not-found') throw error;
            if ((repository.head?.id ?? null) !== binding.pending.head) {
                // The result may have been pruned before this device returned.
                // Review both sides rather than inferring which writes occurred.
                first = true;
                baseEntries = [];
            }
        }
    }
    const base = byPath(baseEntries);
    const remote = byPath(repository.head?.entries ?? []);
    const delta = mergeCloudSaves(base, local, remote);
    const conflicts = new Set(delta.conflicts.map(conflict => conflict.path));
    const removing = [...remote.keys()].some(path => !delta.merged.has(path) && !conflicts.has(path));
    return {
        ...delta, local, remote, repository, first, removing, baseEntries,
        confirm: (first && local.size > 0) || removing
    };
}

export async function prepareCloudRestore(root, owner, repository, version) {
    const local = await snapshotCloudSaves(root);
    const binding = await readCloudBinding(root);
    if (binding?.owner === owner && binding.pending) throw cloudError('local-changes');
    const base = byPath(binding?.owner === owner ? binding.entries : []);
    if (saveDifferences(base, local).length) throw cloudError('local-changes');
    return {
        local, remote:byPath(repository.head?.entries ?? []), repository,
        merged:byPath(version.entries), conflicts:[], baseEntries:manifest(base), confirm:true, restore:true
    };
}

async function downloadCloudChanges(incoming, options, request) {
    if (incoming.reduce((total, change) => total + (change.after?.size ?? 0), 0) > maxTransferSize) {
        throw cloudError('save-limit');
    }
    const writes = [], deletes = [], expected = new Map();
    const downloads = new Map();
    for (const {path,before,after} of incoming) {
        expected.set(path, fileHash(before));
        if (!after) {
            deletes.push(path);
            continue;
        }
        let download = downloads.get(after.hash);
        if (!download) {
            const response = await request('/blobs/' + after.hash, {...options, raw:true});
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (await saveHash(bytes) !== after.hash) throw cloudError('invalid-save');
            download = {bytes, blob:new Blob([bytes])};
            downloads.set(after.hash, download);
        }
        if (download.bytes.length !== after.size) throw cloudError('invalid-save');
        validateSaveBytes(path, download.bytes);
        writes.push({path, bytes:download.blob, hash:after.hash});
    }
    return {writes,deletes,expected};
}

export async function finishCloudSync(root, owner, plan, choices = new Map(), request = cloudRequest) {
    const next = new Map(plan.merged);
    for (const conflict of plan.conflicts) {
        const choice = choices.get(conflict.path);
        if (choice !== 'local' && choice !== 'remote') throw cloudError('unresolved');
        if (conflict[choice]) next.set(conflict.path, conflict[choice]);
    }
    const entries = manifest(next);
    const bytes = [...new Map(entries.map(entry => [entry.hash, entry.size])).values()].reduce((a,b) => a + b, 0);
    if (bytes > plan.repository.limit) throw cloudError('quota');

    const options = {account:owner};
    const present = await request('/repository', options);
    const expectedHead = plan.repository.head?.id ?? null;
    if ((present.head?.id ?? null) !== expectedHead) throw cloudError('head-changed');
    const incoming = saveDifferences(plan.local, next);
    const changes = await downloadCloudChanges(incoming, options, request);
    if (saveDifferences(plan.local, await snapshotCloudSaves(root)).length) throw cloudError('save-changed');
    let repository = present;
    const outgoing = saveDifferences(plan.remote, next);
    if (outgoing.length) {
        const updates = [], newHashes = new Map();
        for (const {path,after} of outgoing) {
            if (!after?.file) continue;
            const headers = {'X-WA2-Save-Path':encodeURIComponent(path)};
            const url = '/blobs/' + after.hash;
            if (!await request(url, {...options, method:'HEAD', headers})) {
                updates.push({url, headers, body:after.file});
                if (!newHashes.has(after.hash) && !await request(url, {...options, method:'HEAD'})) {
                    newHashes.set(after.hash, after.size);
                }
            }
        }
        const extra = [...newHashes.values()].reduce((a,b) => a + b, 0);
        if (present.used + extra > present.limit) throw cloudError('quota');
        for (const {url,headers,body} of updates) await request(url, {...options, method:'PUT', headers, body});
        const requestId = crypto.randomUUID();
        const pending = {id:requestId, head:expectedHead, local:manifest(plan.local)};
        const intent = JSON.stringify({owner, entries:plan.baseEntries, pending});
        await applyCloudSaveChanges(root, {writes:[],deletes:[],expected:new Map(),binding:intent});
        repository = await request('/commits', {...options, method:'POST', json:{baseId:expectedHead, entries, requestId}});
    } else if (incoming.length) {
        repository = await request('/repository', options);
        if ((repository.head?.id ?? null) !== expectedHead) throw cloudError('head-changed');
    }
    const binding = JSON.stringify({owner, commit:repository.head?.id ?? null, entries:repository.head?.entries ?? []});
    await applyCloudSaveChanges(root, {...changes,binding});
    return repository;
}

async function validateAutomaticItem(item) {
    if (!item || typeof item.id !== 'string' || !commitPattern.test(item.id)
        || typeof item.hash !== 'string' || !hashPattern.test(item.hash)
        || !(item.bytes instanceof Blob) || item.size !== item.bytes.size
        || item.size < 1 || item.size > maxSaveSize) throw cloudError('invalid-save');
    const data = new Uint8Array(await item.bytes.arrayBuffer());
    validateSaveBytes(item.path, data);
    if (await saveHash(data) !== item.hash) throw cloudError('invalid-save');
}

function includesAutomaticItem(version, {path,hash,size}) {
    return Array.isArray(version?.entries)
        && version.entries.some(save => save.path === path && save.hash === hash && save.size === size);
}

async function lookupCloudCommit(id, options, request) {
    try { return await request('/commits/' + id, options); }
    catch (error) {
        if (error.code !== 'not-found') throw error;
        return null;
    }
}

async function ensureAutomaticBlob(item, repository, options, request) {
    const headers = {'X-WA2-Save-Path':encodeURIComponent(item.path)};
    const url = '/blobs/' + item.hash;
    if (await request(url, {...options, method:'HEAD', headers})) return;
    if (repository.used + item.size > repository.limit && !await request(url, {...options, method:'HEAD'})) {
        throw cloudError('quota');
    }
    await request(url, {...options, method:'PUT', headers, body:item.bytes});
}

export async function publishAutomaticSave(root, owner, item, request = cloudRequest) {
    const binding = await readCloudBinding(root);
    if (!binding || binding.owner !== owner) throw cloudError('setup-required');
    const {pending, ...previousBinding} = binding;
    if (pending && pending.mode !== 'automatic') throw cloudError('manual-sync-required');
    if (pending && pending.id !== item?.id) throw cloudError('auto-conflict');

    await validateAutomaticItem(item);
    const {id, path, hash, size} = item;
    const entry = {path,hash,size};
    const options = {account:owner};
    const base = byPath(binding.entries);
    const nextBase = new Map(base).set(path, entry);
    const alreadyRecorded = fileHash(base.get(path)) === hash;

    async function acknowledge(repository) {
        if (pending || !alreadyRecorded) {
            await writeCloudBinding(root, {owner, commit:repository.head?.id ?? null, entries:manifest(nextBase)});
        }
        return repository;
    }

    // The same ID can be retried after the response or the local binding write
    // was lost. A historical success still only advances this file's baseline.
    if (pending && !includesAutomaticItem({entries:pending.local}, item)) throw cloudError('auto-conflict');

    for (let attempt = 0; attempt < 2; ++attempt) {
        const committed = await lookupCloudCommit(id, options, request);
        if (committed && !includesAutomaticItem(committed, item)) throw cloudError('auto-conflict');
        const repository = await request('/repository', options);
        const head = repository.head?.id ?? null;
        if (committed || includesAutomaticItem(repository.head, item)) return acknowledge(repository);
        if (pending && head !== pending.head) throw cloudError('auto-conflict');

        const remote = byPath(repository.head?.entries ?? []);
        if (fileHash(remote.get(path)) !== fileHash(base.get(path))) throw cloudError('auto-conflict');
        await ensureAutomaticBlob(item, repository, options, request);
        const next = manifest(remote.set(path, entry));
        await writeCloudBinding(root, {...previousBinding,
            pending:{mode:'automatic', id, head, local:manifest(nextBase)}});
        try {
            const published = await request('/commits', {...options, method:'POST', json:{baseId:head, entries:next, requestId:id}});
            if (!includesAutomaticItem(published.head, item)) throw cloudError('auto-conflict');
            await writeCloudBinding(root, {owner, commit:published.head.id, entries:manifest(nextBase)});
            return published;
        } catch (error) {
            const retry = error.code === 'head-changed' || error.code === 'request-id-used';
            if (!pending && ['head-changed','history-limit','missing-blob','invalid-manifest'].includes(error.code)) {
                await writeCloudBinding(root, previousBinding);
            }
            if (!retry || attempt === 1) throw error;
        }
    }
}

async function archiveRequestId(id) {
    // UUIDv8 keeps an archived result separate from a queued UUIDv4 HEAD
    // publication, even if manual reconciliation stops after writing history.
    const seed = new TextEncoder().encode('wa2-cloud-save-archive-v1:' + id);
    const digest = await crypto.subtle.digest('SHA-256', seed);
    const bytes = new Uint8Array(digest, 0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const idHex = hex(bytes);
    return [idHex.slice(0,8), idHex.slice(8,12), idHex.slice(12,16), idHex.slice(16,20), idHex.slice(20)].join('-');
}

export async function archiveAutomaticSave(root, owner, item, expectedHead, request = cloudRequest) {
    const binding = await readCloudBinding(root);
    if (!binding || binding.owner !== owner) throw cloudError('setup-required');
    if (expectedHead !== null && (typeof expectedHead !== 'string' || !commitPattern.test(expectedHead))) {
        throw cloudError('head-changed');
    }
    await validateAutomaticItem(item);
    const requestId = await archiveRequestId(item.id);
    const options = {account:owner};
    const previous = await lookupCloudCommit(requestId, options, request);
    if (previous && !includesAutomaticItem(previous, item)) throw cloudError('auto-conflict');
    const repository = await request('/repository', options);
    if ((repository.head?.id ?? null) !== expectedHead) throw cloudError('head-changed');
    if (previous) return {...repository, archived:previous};
    if (includesAutomaticItem(repository.head, item)) return {...repository, archived:repository.head};

    await ensureAutomaticBlob(item, repository, options, request);
    const {path,hash,size} = item;
    const remote = byPath(repository.head?.entries ?? []);
    const entries = manifest(remote.set(path, {path,hash,size}));
    const result = await request('/commits', {...options, method:'POST', json:{
        baseId:expectedHead, entries, requestId, historyOnly:true
    }});
    if ((result.head?.id ?? null) !== expectedHead) throw cloudError('head-changed');
    if (!includesAutomaticItem(result.archived, item)) throw cloudError('auto-conflict');
    return result;
}

export async function pullAutomaticCloudSaves(root, owner, request = cloudRequest, available = () => true,
    withSaveLock = operation => operation(), protectedPaths = new Set()) {
    if (!available()) return null;
    const state = await withSaveLock(async () => {
        if (!available()) return null;
        return {binding:await readCloudBinding(root), local:await snapshotCloudSaves(root)};
    });
    if (!state || !available()) return null;
    const {binding, local} = state;
    if (binding ? binding.owner !== owner : local.size > 0) throw cloudError('setup-required');
    if (binding?.pending) throw cloudError('manual-sync-required');

    const options = {account:owner};
    const repository = await request('/repository', options);
    if (!available()) return null;
    const base = byPath(binding?.entries ?? []);
    const remote = byPath(repository.head?.entries ?? []);
    const head = repository.head?.id ?? null;
    const incoming = [], conflicts = [];
    const nextBase = new Map(base);
    for (const change of saveDifferences(base, remote)) {
        const {path,before,after} = change;
        if (protectedPaths.has(path)) {
            conflicts.push(path);
            continue;
        }
        const here = fileHash(local.get(path));
        if (here !== fileHash(after)) {
            if (here !== fileHash(before)) {
                conflicts.push(path);
                continue;
            }
            incoming.push(change);
        }
        if (after) nextBase.set(path, after);
        else nextBase.delete(path);
    }
    const result = {...repository, conflicts};
    if (binding && binding.commit === head && !saveDifferences(base, nextBase).length) return result;
    const changes = await downloadCloudChanges(incoming, options, request);
    if (!available()) return null;
    const present = await request('/repository', options);
    if ((present.head?.id ?? null) !== head) throw cloudError('head-changed');
    if (!available()) return null;
    return withSaveLock(async () => {
        if (!available()) return null;
        if (saveDifferences(local, await snapshotCloudSaves(root)).length) throw cloudError('save-changed');
        if (!available()) return null;
        const metadata = JSON.stringify({owner, commit:head, entries:manifest(nextBase)});
        await applyCloudSaveChanges(root, {...changes,binding:metadata});
        return {...present, conflicts};
    });
}
