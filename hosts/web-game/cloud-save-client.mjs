import { applyCloudSaveChanges, cloudSaveBindingFile, maxCloudSaveBindingSize, snapshotCloudSaves, validateSaveBytes } from './save-transfer.mjs';
import { mergeCloudSaves } from './cloud-save-merge.mjs';
import { maxTransferSize } from './save-zip.mjs';

export const cloudEndpoint = '/api/cloud-save/v1';
const byPath = entries => new Map(entries.map(entry => [entry.path, entry]));
const fileHash = entry => entry?.hash ?? null;
const manifest = entries => [...entries.values()].map(({path,hash,size}) => ({path,hash,size}));

export function cloudError(code) {
    return Object.assign(new Error(code), {code});
}

export async function cloudRequest(path, { method = 'GET', account, json, body, headers, raw = false } = {}) {
    const requestHeaders = new Headers(headers);
    if (account) requestHeaders.set('X-WA2-Cloud-Account', account);
    if (json !== undefined) {
        requestHeaders.set('Content-Type', 'application/json');
        body = JSON.stringify(json);
    }
    const response = await fetch(cloudEndpoint + path, {
        method, headers: requestHeaders, body, cache: 'no-store', credentials: 'same-origin',
        redirect: 'error', signal: AbortSignal.timeout(45000)
    });
    if (method === 'HEAD' && response.status === 404) return false;
    if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw cloudError(error?.error ?? (response.status === 404 ? 'unavailable' : 'cloud-failed'));
    }
    if (method === 'HEAD') return true;
    return raw ? response : response.status === 204 ? null : response.json();
}

async function readBinding(root) {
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

export function saveDifferences(current, next) {
    return [...new Set([...current.keys(), ...next.keys()])].sort()
        .filter(path => fileHash(current.get(path)) !== fileHash(next.get(path)))
        .map(path => ({path, before:current.get(path) ?? null, after:next.get(path) ?? null}));
}

export async function prepareCloudSync(root, owner, repository, request = cloudRequest) {
    const local = await snapshotCloudSaves(root);
    const binding = await readBinding(root);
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
    const binding = await readBinding(root);
    if (binding?.owner === owner && binding.pending) throw cloudError('local-changes');
    const base = byPath(binding?.owner === owner ? binding.entries : []);
    if (saveDifferences(base, local).length) throw cloudError('local-changes');
    return {
        local, remote:byPath(repository.head?.entries ?? []), repository,
        merged:byPath(version.entries), conflicts:[], baseEntries:manifest(base), confirm:true, restore:true
    };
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
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
            const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
            if (hash !== after.hash) throw cloudError('invalid-save');
            download = {bytes, blob:new Blob([bytes])};
            downloads.set(after.hash, download);
        }
        if (download.bytes.length !== after.size) throw cloudError('invalid-save');
        validateSaveBytes(path, download.bytes);
        writes.push({path, bytes:download.blob, hash:after.hash});
    }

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
    await applyCloudSaveChanges(root, {writes,deletes,expected,binding});
    return repository;
}
