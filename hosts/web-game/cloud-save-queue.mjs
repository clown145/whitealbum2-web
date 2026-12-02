export const cloudSaveSystemDelay = 5 * 60 * 1000;

const queues = 'saves';
const paths = 'paths';
const isSystem = path => path.endsWith('/Sys.sav');

function openDatabase(indexedDB, name) {
    return new Promise((resolve, reject) => {
        if (!indexedDB) {
            reject(new DOMException('Cloud save queue requires IndexedDB', 'NotSupportedError'));
            return;
        }
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => {
            const database = request.result;
            const items = database.createObjectStore(queues, {keyPath:'position', autoIncrement:true});
            items.createIndex('id', 'id', {unique:true});
            items.createIndex('owner', 'owner');
            database.createObjectStore(paths, {keyPath:['owner','path']});
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}

function resultOf(request, next) {
    request.onsuccess = () => next(request.result);
}

function transact(database, mode, work) {
    return new Promise((resolve, reject) => {
        const options = mode === 'readwrite' ? {durability:'strict'} : undefined;
        const transaction = database.transaction([queues, paths], mode, options);
        let result;
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error ?? new DOMException('Cloud save queue transaction aborted', 'AbortError'));
        work(transaction.objectStore(queues), transaction.objectStore(paths), value => { result = value; });
    });
}

function saveBlob(bytes) {
    if (bytes instanceof Blob) return bytes;
    if (ArrayBuffer.isView(bytes) || bytes instanceof ArrayBuffer) return new Blob([bytes]);
    throw new TypeError('Expected save bytes');
}

async function fingerprint(blob) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createCloudSaveQueue({indexedDB = globalThis.indexedDB, name = 'wa2-cloud-save-queue-v1'} = {}) {
    let opening;
    let previous = Promise.resolve();

    async function database() {
        if (!opening) {
            opening = openDatabase(indexedDB, name);
            try {
                const connection = await opening;
                connection.onversionchange = () => {
                    connection.close();
                    opening = undefined;
                };
            } catch (error) {
                opening = undefined;
                throw error;
            }
        }
        return opening;
    }

    // Digest completion may otherwise reorder rapid saves from this tab.
    function serial(work) {
        const active = previous.then(work);
        previous = active.catch(() => {});
        return active;
    }

    async function enqueue(owner, path, bytes, now = Date.now()) {
        if (typeof owner !== 'string' || !owner || typeof path !== 'string' || !path || !Number.isFinite(now)) {
            throw new TypeError('Invalid cloud save queue entry');
        }
        const blob = saveBlob(bytes);
        if (!blob.size) throw new TypeError('Empty save snapshot');
        return serial(async () => {
            const hash = await fingerprint(blob);
            const system = isSystem(path);
            return transact(await database(), 'readwrite', (items, state, finish) => {
                resultOf(state.get([owner,path]), last => {
                    if (last?.hash === hash) return finish(null);
                    const create = () => {
                        const item = {id:crypto.randomUUID(), path, hash, size:blob.size, bytes:blob, owner,
                            createdAt:now, dueAt:system ? now + cloudSaveSystemDelay : now, frozen:false};
                        resultOf(items.add(item), position => finish({...item, position}));
                        state.put({owner, path, hash, lastId:item.id, pendingId:system ? item.id : null});
                    };
                    if (!system || !last?.pendingId) return create();
                    resultOf(items.index('id').get(last.pendingId), old => {
                        if (!old || old.frozen) return create();
                        const item = {...old, hash, size:blob.size, bytes:blob};
                        items.put(item);
                        state.put({...last, hash});
                        finish(item);
                    });
                });
            });
        });
    }

    async function list(owner) {
        return serial(async () => transact(await database(), 'readonly', (items, _, finish) => {
            resultOf(items.index('owner').getAll(owner), finish);
        }));
    }

    async function claim(owner, id, now = Date.now()) {
        return serial(async () => transact(await database(), 'readwrite', (items, state, finish) => {
            resultOf(items.index('id').get(id), item => {
                if (!item || item.owner !== owner || item.dueAt > now) return finish(null);
                if (item.frozen) return finish(item);
                const frozen = {...item, frozen:true};
                items.put(frozen);
                if (isSystem(item.path)) {
                    resultOf(state.get([owner,item.path]), last => {
                        if (last?.pendingId === id) state.put({...last, pendingId:null});
                    });
                }
                finish(frozen);
            });
        }));
    }

    async function expedite(owner, now = Date.now()) {
        return serial(async () => transact(await database(), 'readwrite', (items, _, finish) => {
            resultOf(items.index('owner').getAll(owner), rows => {
                for (const item of rows) {
                    if (!item.frozen && item.dueAt > now && isSystem(item.path)) items.put({...item, dueAt:now});
                }
                finish();
            });
        }));
    }

    async function discard(owner, records) {
        const wanted = new Map(Array.from(records, record => typeof record === 'string' ? [record,null] : [record.id,record.hash]));
        if (!wanted.size) return 0;
        return serial(async () => transact(await database(), 'readwrite', (items, state, finish) => {
            let removed = 0;
            for (const [id,hash] of wanted) {
                resultOf(items.index('id').get(id), item => {
                    if (!item || item.owner !== owner || (hash !== null && item.hash !== hash)) return;
                    items.delete(item.position);
                    const pathKey = [owner,item.path];
                    resultOf(state.get(pathKey), last => {
                        if (last?.lastId === id) state.delete(pathKey);
                    });
                    finish(++removed);
                });
            }
            finish(0);
        }));
    }

    return {enqueue, list, claim, expedite, discard, acknowledge:(owner,id) => discard(owner,[id])};
}
