// Emscripten's JS filesystem uses WASI errno values for its libc bindings.
const errno = { exists: 20, invalid: 28, io: 29, missing: 44, overflow: 61, readOnly: 69 };
const directoryMode = 0o40555;
const fileMode = 0o100444;

function manifestTree(manifest) {
  if (manifest?.version !== 1 || !Array.isArray(manifest.files)) {
    throw new TypeError('Expected a version 1 remote resource manifest');
  }
  const root = { children: new Map() };
  for (const file of manifest.files) {
    if (typeof file.path !== 'string' || !Number.isSafeInteger(file.size) || file.size < 0) {
      throw new TypeError('Invalid remote file path or size');
    }
    const parts = file.path.split('/');
    if (parts.some(name => !name || name === '.' || name === '..' || /[\\\0]/.test(name))) {
      throw new TypeError('Expected a relative resource path');
    }
    let parent = root;
    for (const name of parts.slice(0, -1)) {
      if (!parent.children.has(name)) parent.children.set(name, { children: new Map() });
      parent = parent.children.get(name);
      if (!parent.children) throw new TypeError('A resource file is also used as a directory');
    }
    const name = parts.at(-1);
    if (parent.children.has(name)) throw new TypeError('Conflicting resource paths');
    parent.children.set(name, { path: file.path, size: file.size });
  }
  return root;
}

// Mount after module initialization, before entering C++. The FS layer owns
// each open file description's cursor and passes a position for pread as well.
export function mountRemotePakFS(FS, manifest, bridge, mountpoint = '/wa2') {
  const tree = manifestTree(manifest);
  const fail = number => { throw new FS.ErrnoError(number); };
  const readOnly = () => fail(errno.readOnly);
  const epoch = new Date(0);
  function getattr(node) {
    const size = node.resource.children ? 4096 : node.resource.size;
    return {
      dev: 1, ino: node.id, mode: node.mode, nlink: 1, uid: 0, gid: 0, rdev: 0,
      size, atime: epoch, mtime: epoch, ctime: epoch, blksize: 4096, blocks: Math.ceil(size / 512),
    };
  }
  function llseek(stream, offset, whence) {
    if (![0, 1, 2].includes(whence)) fail(errno.invalid);
    const base = whence === 1 ? stream.position : whence === 2 ? getattr(stream.node).size : 0;
    const position = base + offset;
    if (!Number.isSafeInteger(position)) fail(errno.overflow);
    if (position < 0) fail(errno.invalid);
    return position;
  }
  const directoryOps = {
    getattr, setattr: readOnly, mknod: readOnly, unlink: readOnly, rmdir: readOnly,
    rename: readOnly, symlink: readOnly, link: readOnly,
    readdir: node => ['.', '..', ...node.resource.children.keys()],
    lookup(parent, name) {
      const item = parent.resource.children.get(name);
      if (!item) fail(errno.missing);
      return createNode(parent, name, item);
    },
  };
  const fileOps = { getattr, setattr: readOnly };
  const directoryStreams = { llseek };
  const fileStreams = {
    open(stream) {
      if ((stream.flags & 3) !== 0) readOnly();
    },
    llseek, write: readOnly, allocate: readOnly,
    read(stream, buffer, offset, length, position) {
      const file = stream.node.resource;
      if (!Number.isSafeInteger(position) || position < 0) fail(errno.invalid);
      const count = Math.min(length, Math.max(0, file.size - position));
      if (count === 0) return 0;
      try {
        // The bridge copies from its bounded mailbox directly into Wasm memory.
        bridge.readInto(file.path, position, buffer, offset, count);
      } catch (error) {
        const failure = new FS.ErrnoError(errno.io);
        failure.cause = error;
        throw failure;
      }
      return count;
    },
  };
  function createNode(parent, name, item) {
    const node = FS.createNode(parent, name, item.children ? directoryMode : fileMode, 0);
    node.resource = item;
    node.node_ops = item.children ? directoryOps : fileOps;
    node.stream_ops = item.children ? directoryStreams : fileStreams;
    return node;
  }
  try {
    FS.mkdir(mountpoint);
  } catch (error) {
    // A caller may have created the mountpoint while preparing other mounts.
    if (error.errno !== errno.exists) throw error;
  }
  return FS.mount({ mount: () => createNode(null, '/', tree) }, {}, mountpoint);
}
