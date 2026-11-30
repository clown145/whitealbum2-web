import { normalizeManifest } from './remote-pak.mjs';

// Only the caller waits. The I/O worker publishes bytes (or an error message)
// before atomically setting the status and waking the caller.
const pending = 0;
const complete = 1;
const headerBytes = 2 * Int32Array.BYTES_PER_ELEMENT;
const capacity = 256 * 1024;

function mailbox() {
  const buffer = new SharedArrayBuffer(headerBytes + capacity);
  return {
    buffer, control: new Int32Array(buffer, 0, 2), data: new Uint8Array(buffer, headerBytes),
  };
}

export async function createPakBridge(input, options = {}) {
  if (typeof document !== 'undefined' || typeof Worker !== 'function' ||
      typeof SharedArrayBuffer !== 'function' || globalThis.crossOriginIsolated === false) {
    throw new Error('Remote PAK reads require a cross-origin-isolated dedicated worker');
  }
  const { baseUrl, persistentCache = true, maxRangeBytes, maxCacheBytes, retries,
    requestTimeoutMs = 20_000, timeoutMs = (requestTimeoutMs * ((retries ?? 2) + 1)) + 5000 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Invalid I/O worker timeout');
  }
  const manifest = normalizeManifest(input, baseUrl);
  const worker = new Worker(new URL('./pak-io-worker.mjs', import.meta.url), { type: 'module' });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('I/O worker initialization timed out')), timeoutMs);
      worker.onerror = event => {
        clearTimeout(timer);
        reject(new Error(event.message || 'I/O worker failed to initialize'));
      };
      worker.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data?.type === 'ready') resolve();
        else reject(new Error(data?.error || 'I/O worker failed to initialize'));
      };
      worker.postMessage({ type: 'init', manifest, options: {
        persistentCache, maxRangeBytes, maxCacheBytes, retries, timeoutMs: requestTimeoutMs,
      } });
    });
  } catch (error) {
    worker.terminate();
    throw error;
  }
  worker.onmessage = null;
  let workerError;
  let lastError = '';
  const statsWaiters = new Set();
  function stop(error) {
    workerError = error;
    for (const reject of statsWaiters) reject(error);
  }
  worker.onerror = event => { stop(new Error(event.message || 'I/O worker stopped')); };
  let box = mailbox();
  const sizes = new Map(manifest.files.map(file => [file.path, file.size]));

  function stats() {
    return new Promise((resolve, reject) => {
      if (workerError) throw workerError;
      const { port1, port2 } = new MessageChannel();
      function release() {
        clearTimeout(timer);
        statsWaiters.delete(fail);
        port1.close();
      }
      function fail(error) {
        release();
        reject(error);
      }
      const timer = setTimeout(() => fail(new Error('I/O worker stats timed out')), Math.min(timeoutMs, 5000));
      statsWaiters.add(fail);
      port1.onmessage = ({ data }) => {
        if (data.error) return fail(new Error(data.error));
        release();
        resolve(data);
      };
      port1.onmessageerror = () => fail(new Error('Invalid I/O worker stats response'));
      try {
        worker.postMessage({ type: 'stats', port: port2 }, [port2]);
      } catch (error) {
        port2.close();
        fail(error);
      }
    });
  }

  function checkRange(path, position, length) {
    if (workerError) throw workerError;
    const size = sizes.get(path);
    if (size === undefined) throw new Error('Missing resource: ' + path);
    if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) ||
        position < 0 || length < 0 || position > size || length > size - position) {
      throw new RangeError('Read outside resource bounds');
    }
  }

  function copyRange(path, position, target, offset, length) {
    checkRange(path, position, length);
    if (!(target instanceof Uint8Array) && !(target instanceof Int8Array)) {
      throw new TypeError('Remote file reads require a byte view');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || length > target.length - offset) {
      throw new RangeError('Read outside destination bounds');
    }
    for (let copied = 0; copied < length;) {
      const count = Math.min(capacity, length - copied);
      Atomics.store(box.control, 0, pending);
      worker.postMessage({ type: 'read', box: box.buffer, path, position: position + copied, length: count });
      Atomics.wait(box.control, 0, pending, timeoutMs);
      const status = Atomics.load(box.control, 0);
      if (status === pending) {
        // A late network response can only write to the abandoned mailbox.
        box = mailbox();
        throw new Error('Remote resource read timed out: ' + path);
      }
      const received = Atomics.load(box.control, 1);
      if (status !== complete) {
        throw new Error(new TextDecoder().decode(box.data.slice(0, received)));
      }
      if (received !== count) throw new Error('I/O worker returned an incomplete range');
      target.set(box.data.subarray(0, count), offset + copied);
      copied += count;
    }
  }
  function readInto(path, position, target, offset, length) {
    try {
      copyRange(path, position, target, offset, length);
      lastError = '';
    } catch (error) {
      lastError = error.message || String(error);
      throw error;
    }
  }
  return {
    manifest, readInto, stats, get lastError() { return lastError; },
    read(path, position, length) {
      checkRange(path, position, length);
      const result = new Uint8Array(length);
      readInto(path, position, result, 0, length);
      return result;
    },
    close() {
      stop(new Error('Remote resource bridge has closed'));
      worker.terminate();
    },
  };
}
