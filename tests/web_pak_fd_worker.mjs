import createFdCheck from './wa2-fd-check.mjs';
import { createPakBridge } from './pak-bridge.mjs';
import { mountRemotePakFS } from './remote-fs.mjs';

// This worker and its test-only Wasm module are staged alongside the production
// VFS by the browser smoke test. Feed it known bytes from its own fixture.
self.onmessage = async ({ data }) => {
  let bridge;
  try {
    const { manifestUrl, path, size, first, last } = data;
    if (typeof path !== 'string' || !Number.isSafeInteger(size) || size < 4 ||
        ![first, last].every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
      throw new TypeError('Invalid fd test fixture');
    }
    const response = await fetch(manifestUrl);
    if (!response.ok) throw new Error('Could not fetch fd test manifest: ' + response.status);
    bridge = await createPakBridge(await response.json(), { baseUrl: response.url, persistentCache: false });
    if (!bridge.manifest.files.some(file => file.path === path)) throw new Error('Test path absent from manifest');
    const wasm = await createFdCheck();
    mountRemotePakFS(wasm.FS, bridge.manifest, bridge);
    const error = wasm.ccall('wa2_fd_check', 'string', ['string', 'number', 'number', 'number'],
      ['/wa2/' + path, size, first, last]);
    if (error) throw new Error(bridge.lastError ? error + ': ' + bridge.lastError : error);
    self.postMessage({ ok: true });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error.message || error) });
  } finally {
    bridge?.close();
  }
};
