#include "game-files.hpp"

#include "memory_backend.h"
#include "wasmfs.h"
#include <emscripten/threading.h>
#include <emscripten/wasmfs.h>
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <climits>
#include <fcntl.h>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>

namespace wa2::web {
namespace {

class RangeFile final : public wasmfs::DataFile {
public:
    RangeFile(wasmfs::Backend* backend, int index, off_t size)
        : DataFile(0444, backend), index_(index), size_(size) {}

private:
    int open(wasmfs::oflags_t flags) override { return (flags & O_ACCMODE) == O_RDONLY ? 0 : -EROFS; }
    int close() override { return 0; }
    int flush() override { return 0; }
    off_t getSize() override { return size_; }
    int setSize(off_t) override { return -EROFS; }
    ssize_t write(const uint8_t*, size_t, off_t) override { return -EROFS; }

    ssize_t read(uint8_t* output, size_t requested, off_t offset) override {
        if (offset < 0) return -EINVAL;
        if (offset >= size_ || !requested) return 0;
        if (emscripten_is_main_browser_thread()) return -EDEADLK;
        constexpr size_t max_transfer = 1024 * 1024;
        const auto available = std::min<off_t>(size_ - offset, std::min<size_t>(requested, SSIZE_MAX));
        size_t done = 0;
        while (done < available) {
            const size_t length = std::min<size_t>(max_transfer, available - done);
            if (!fetch_range(output + done, offset + done, length))
                return done ? static_cast<ssize_t>(done) : -EIO;
            done += length;
        }
        return static_cast<ssize_t>(done);
    }

    bool fetch_range(uint8_t* output, off_t offset, size_t length) const {
        // The owning pthread keeps its stack and destination live until the
        // browser has copied the bytes (or reported an error). The browser's
        // event loop remains available to fetch, SDL and the OPFS worker.
        std::atomic<int> state{0};
        MAIN_THREAD_EM_ASM({
            const index = $0;
            const offset = $1;
            const length = $2;
            const dest = $3 >>> 0;
            const state = $4 >>> 0;
            (async () => {
                let status = -1;
                try {
                    const bytes = await Module['wa2ReadRange'](index, offset, length);
                    if (!(bytes instanceof Uint8Array) || bytes.length !== length)
                        throw new Error('Invalid range returned to WasmFS');
                    new Uint8Array(wasmMemory.buffer).set(bytes, dest);
                    status = 1;
                } catch (error) {
                    console.error('WA2 resource read failed', error);
                } finally {
                    const words = new Int32Array(wasmMemory.buffer);
                    Atomics.store(words, state / 4, status);
                    Atomics.notify(words, state / 4);
                }
            })();
        }, index_, static_cast<double>(offset), length, output, &state);
        int complete;
        while (!(complete = state.load(std::memory_order_acquire))) {
            emscripten_futex_wait(&state, 0, INFINITY);
        }
        return complete > 0;
    }

    int index_;
    off_t size_;
};

// Only the manifest creates entries. WasmFS can open, enumerate and seek
// using ordinary libc interfaces without fetching any PAK data at mount.
struct ManifestEntry {
    int index = -1;
    off_t size = 0;
    std::map<std::string, ManifestEntry> children;
};

class ResourceDirectory final : public wasmfs::MemoryDirectory {
public:
    ResourceDirectory(wasmfs::Backend* backend, const ManifestEntry& parent)
        : MemoryDirectory(0555, backend) {
        for (const auto& [name, entry] : parent.children) {
            if (entry.index < 0) insertChild(name, std::make_shared<ResourceDirectory>(backend, entry));
            else insertChild(name, std::make_shared<RangeFile>(backend, entry.index, entry.size));
        }
    }

private:
    std::shared_ptr<wasmfs::DataFile> insertDataFile(const std::string&, mode_t) override { return {}; }
    std::shared_ptr<wasmfs::Directory> insertDirectory(const std::string&, mode_t) override { return {}; }
    std::shared_ptr<wasmfs::Symlink> insertSymlink(const std::string&, const std::string&) override { return {}; }
    int insertMove(const std::string&, std::shared_ptr<wasmfs::File>) override { return -EROFS; }
    int removeChild(const std::string&) override { return -EROFS; }
};

class ResourceBackend final : public wasmfs::Backend {
public:
    explicit ResourceBackend(const ManifestEntry& tree)
        : root_(std::make_shared<ResourceDirectory>(this, tree)) {}
    std::shared_ptr<wasmfs::Directory> createDirectory(mode_t) override { return root_; }
    std::shared_ptr<wasmfs::DataFile> createFile(mode_t) override { return {}; }
    std::shared_ptr<wasmfs::Symlink> createSymlink(std::string) override { return {}; }
private:
    std::shared_ptr<ResourceDirectory> root_;
};

void add_entry(ManifestEntry& root, std::string_view path, int index, off_t size) {
    auto* parent = &root;
    for (;;) {
        const auto split = path.find('/');
        const auto part = path.substr(0, split);
        if (part.empty() || part == "." || part == ".." || part.size() > 255)
            throw std::runtime_error("Invalid resource name in manifest");
        auto& entry = parent->children[std::string(part)];
        if (entry.index >= 0) throw std::runtime_error("Conflicting resource paths in manifest");
        if (split == path.npos) {
            if (!entry.children.empty()) throw std::runtime_error("File masks a resource directory");
            entry.index = index;
            entry.size = size;
            return;
        }
        path.remove_prefix(split + 1);
        parent = &entry;
    }
}

} // namespace

void mount_game_files() {
    if (emscripten_is_main_browser_thread())
        throw std::runtime_error("Game filesystem initialization requires an application pthread");
    const int count = MAIN_THREAD_EM_ASM_INT({ return Module['wa2Files'].length; });
    ManifestEntry tree;
    for (int i = 0; i < count; ++i) {
        const auto length = MAIN_THREAD_EM_ASM_INT({ return lengthBytesUTF8(Module['wa2Files'][$0].path); }, i);
        if (length <= 0 || length >= 4096) throw std::runtime_error("Invalid resource path length");
        std::string path(length, '\0');
        MAIN_THREAD_EM_ASM({ stringToUTF8(Module['wa2Files'][$0].path, $1, $2); }, i, path.data(), length + 1);
        const auto size = MAIN_THREAD_EM_ASM_DOUBLE({ return Module['wa2Files'][$0].size; }, i);
        if (!(size >= 0 && size <= 9007199254740991.0 && size == std::floor(size)))
            throw std::runtime_error("Invalid resource size in manifest");
        add_entry(tree, path, i, static_cast<off_t>(size));
    }
    auto* resources = wasmfs::wasmFS.addBackend(std::make_unique<ResourceBackend>(tree));
    if (wasmfs_create_directory("/wa2", 0555, reinterpret_cast<::backend_t>(resources)) != 0)
        throw std::runtime_error("Could not mount game resources");
    auto* opfs = wasmfs_create_opfs_backend();
    if (!opfs || wasmfs_create_directory("/saves", 0700, opfs) != 0)
        throw std::runtime_error("Could not mount persistent game storage");
}
}
