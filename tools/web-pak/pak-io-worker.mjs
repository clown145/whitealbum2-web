import { RemotePakStore } from './remote-pak.mjs';
import { OpfsRangeCache } from './opfs-cache.mjs';

let store;
self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    try {
      const { persistentCache, ...options } = data.options;
      if (persistentCache) options.persistentCache = new OpfsRangeCache();
      store = new RemotePakStore(data.manifest, options);
      self.postMessage({ type: 'ready' });
    } catch (error) {
      self.postMessage({ type: 'error', error: String(error.message || error) });
    }
    return;
  }
  if (data.type === 'stats') {
    try {
      data.port.postMessage(store ? store.stats() : { error: 'Remote PAK store has not initialized' });
    } finally {
      data.port.close();
    }
    return;
  }
  if (data.type !== 'read') return;
  const control = new Int32Array(data.box, 0, 2);
  const output = new Uint8Array(data.box, control.byteLength);
  let size, status;
  try {
    const bytes = await store.read(data.path, data.position, data.length);
    if (bytes.length !== data.length) throw new Error('Remote storage returned an incomplete range');
    output.set(bytes);
    size = bytes.length;
    status = 1;
  } catch (error) {
    const message = new TextEncoder().encode(String(error.message || error).slice(0, 2048));
    output.set(message);
    size = message.byteLength;
    status = -1;
  }
  Atomics.store(control, 1, size);
  Atomics.store(control, 0, status);
  Atomics.notify(control, 0);
};
