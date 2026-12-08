#include "game-files.hpp"

#include "memory_backend.h"
#include "wasmfs.h"
#include <emscripten/threading.h>
#include <emscripten/wasmfs.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <climits>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace wa2::web {
namespace {

// Read-only in-WASM slab cache for immutable mounted PAK ranges. Populated
// opportunistically from bytes already resident in JS memory so sequential
// movie, audio and Win32 reads avoid repeated pthread -> main-thread futex IPC.
class ReadCache {
public:
    static constexpr size_t max_slot_bytes = 256 * 1024;
    static constexpr size_t max_slots = 16;

    size_t read(int index, off_t offset, uint8_t* output, size_t requested) {
        std::lock_guard lock(mutex_);
        for (auto& slot : slots_) {
            if (slot.index != index || offset < slot.start) continue;
            const auto rel = static_cast<uint64_t>(offset - slot.start);
            if (rel >= slot.bytes.size()) continue;
            const auto available = static_cast<size_t>(slot.bytes.size() - rel);
            const auto copy = std::min(requested, available);
            std::memcpy(output, slot.bytes.data() + rel, copy);
            slot.used = ++serial_;
            return copy;
        }
        return 0;
    }

    void store(int index, off_t start, std::vector<uint8_t>&& data) {
        if (data.empty() || data.size() > max_slot_bytes) return;
        std::lock_guard lock(mutex_);
        const auto end = start + static_cast<off_t>(data.size());
        Slot* target = nullptr;
        for (auto& slot : slots_) {
            if (slot.index == index && slot.start <= start &&
                slot.start + static_cast<off_t>(slot.bytes.size()) >= end) {
                slot.used = ++serial_;
                return;
            }
            if (slot.index == index && start <= slot.start &&
                end >= slot.start + static_cast<off_t>(slot.bytes.size())) {
                target = &slot;
                break;
            }
        }
        if (!target) {
            if (slots_.size() < max_slots) {
                slots_.emplace_back();
                target = &slots_.back();
            } else {
                target = &*std::min_element(slots_.begin(), slots_.end(),
                    [](const Slot& a, const Slot& b) { return a.used < b.used; });
            }
        }
        target->index = index;
        target->start = start;
        target->used = ++serial_;
        target->bytes = std::move(data);
    }

private:
    struct Slot {
        int index = -1;
        off_t start = 0;
        uint64_t used = 0;
        std::vector<uint8_t> bytes;
    };

    std::mutex mutex_;
    std::vector<Slot> slots_;
    uint64_t serial_ = 0;
};

ReadCache& read_cache() {
    static ReadCache cache;
    return cache;
}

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
            const off_t cur_offset = offset + static_cast<off_t>(done);
            const size_t remaining = static_cast<size_t>(available - done);
            if (const size_t hit = read_cache().read(index_, cur_offset, output + done, remaining)) {
                done += hit;
                continue;
            }
            const size_t length = std::min<size_t>(max_transfer, remaining);
            const off_t file_left = size_ - cur_offset;
            if (length < ReadCache::max_slot_bytes) {
                const size_t max_buffer = static_cast<size_t>(
                    std::min<off_t>(file_left, static_cast<off_t>(ReadCache::max_slot_bytes)));
                std::vector<uint8_t> slab(max_buffer);
                size_t received = 0;
                if (!fetch_range_buffered(slab.data(), cur_offset, length, max_buffer, received))
                    return done ? static_cast<ssize_t>(done) : -EIO;
                std::memcpy(output + done, slab.data(), length);
                slab.resize(received);
                read_cache().store(index_, cur_offset, std::move(slab));
                done += length;
                continue;
            }
            if (!fetch_range(output + done, cur_offset, length))
                return done ? static_cast<ssize_t>(done) : -EIO;
            done += length;
        }
        return static_cast<ssize_t>(done);
    }

    bool fetch_range_buffered(uint8_t* output, off_t offset, size_t length, size_t max_buffer, size_t& received) const {
        std::atomic<int> state{0};
        uint32_t actual = 0;
        MAIN_THREAD_EM_ASM({
            const index = $0;
            const offset = $1;
            const length = $2;
            const maxBuffer = $3;
            const dest = $4 >>> 0;
            const state = $5 >>> 0;
            const actualOut = $6 >>> 0;
            (async () => {
                let status = -1;
                try {
                    const reader = Module['wa2ReadBuffered'];
                    const bytes = typeof reader === 'function'
                        ? await reader(index, offset, length, maxBuffer)
                        : await Module['wa2ReadRange'](index, offset, length);
                    if (!(bytes instanceof Uint8Array) || bytes.length < length || bytes.length > maxBuffer)
                        throw new Error('Invalid buffered range returned to WasmFS');
                    new Uint8Array(wasmMemory.buffer).set(bytes, dest);
                    new Uint32Array(wasmMemory.buffer)[actualOut >>> 2] = bytes.length;
                    status = 1;
                } catch (error) {
                    console.error('WA2 resource read failed', error);
                } finally {
                    const words = new Int32Array(wasmMemory.buffer);
                    Atomics.store(words, state >>> 2, status);
                    Atomics.notify(words, state >>> 2);
                }
            })();
        }, index_, static_cast<double>(offset), length, max_buffer, output, &state, &actual);
        int complete;
        while (!(complete = state.load(std::memory_order_acquire))) {
            emscripten_futex_wait(&state, 0, INFINITY);
        }
        received = actual;
        return complete > 0;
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
                    Atomics.store(words, state >>> 2, status);
                    Atomics.notify(words, state >>> 2);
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

std::string cloud_save_path(const std::filesystem::path& root, const std::filesystem::path& path) {
    auto relative = path.lexically_relative(root).generic_string();
    for (auto& byte : relative) if (byte >= 'A' && byte <= 'Z') byte = char(byte + ('a' - 'A'));
    constexpr std::string_view prefix = "documents/leaf/";
    const auto separator = relative.rfind('/');
    if (!relative.starts_with(prefix) || separator < prefix.size()) return {};
    const std::string_view name(relative);
    const auto directory = name.substr(prefix.size(), separator - prefix.size());
    std::string canonical = "Documents/Leaf/WHITE ALBUM2";
    if (directory == "white album2 -introductory chapter-") canonical += " -introductory chapter-";
    else if (directory == "white album2 -closing chapter-") canonical += " -closing chapter-";
    else if (directory != "white album2") return {};
    const auto filename = name.substr(separator + 1);
    if (filename == "sys.sav") return canonical + "/Sys.sav";
    if (filename == "save_q.sav") return canonical + "/save_Q.sav";
    if (filename.size() != 11 || !filename.starts_with("save_") || !filename.ends_with(".sav") ||
        filename[5] < '0' || filename[5] > '9' || filename[6] < '0' || filename[6] > '9') return {};
    canonical += '/';
    canonical += filename;
    return canonical;
}

bool complete_save_file(std::ifstream& stream, std::string_view path, std::size_t size) {
    if (path.ends_with("/Sys.sav")) {
        constexpr std::size_t read_history = 0x80000, galleries = 2 * 1000000, flags = 0x1000;
        return size == read_history || size == read_history + galleries || size == read_history + galleries + flags;
    }

    // Main writes a manual/quick save through three successive writable
    // handles. The final globals record distinguishes the complete snapshot
    // from the earlier scene-only and VM-only closes.
    std::array<unsigned char, 12> header{};
    const auto read = [&](std::size_t offset, std::size_t length) {
        return stream.seekg(static_cast<std::streamoff>(offset)) &&
            stream.read(reinterpret_cast<char*>(header.data()), static_cast<std::streamsize>(length));
    };
    const auto word = [&](std::size_t offset) {
        return std::uint32_t(header[offset]) | (std::uint32_t(header[offset + 1]) << 8) |
            (std::uint32_t(header[offset + 2]) << 16) | (std::uint32_t(header[offset + 3]) << 24);
    };
    if (!read(0, 4)) return false;
    const auto version = word(0);
    const std::size_t script = version == 1 ? 0x140d4 : 0x134d4;
    if ((version != 1 && version != 2) || size < script + 20 || !read(script, 12)) return false;
    const auto last_frame = word(4);
    const auto vm_size = word(8);
    const auto globals = script + vm_size;
    return word(0) == 0x30302e31 && last_frame < 5 && vm_size == 12 + (last_frame + 1) * 0xd190 &&
        globals + 8 <= size && read(globals, 8) && word(0) == size - globals && word(4) <= 1024;
}

} // namespace

void mount_game_files() {
    if (emscripten_is_main_browser_thread())
        throw std::runtime_error("Game filesystem initialization requires an application pthread");
    // Transfer the entire resource manifest in a single serialized buffer.
    const int byte_len = MAIN_THREAD_EM_ASM_INT({
        try {
            const files = Module['wa2Files'];
            if (!Array.isArray(files)) throw new Error('Missing wa2Files manifest');
            const lines = [];
            for (let i = 0; i < files.length; ++i) {
                const entry = files[i];
                const path = entry?.path;
                const size = entry?.size;
                if (typeof path !== 'string' || !path.length || path.includes('\0') || path.includes('\n') || path.includes('\t'))
                    throw new Error('Invalid resource path in manifest');
                const pathBytes = lengthBytesUTF8(path);
                if (pathBytes <= 0 || pathBytes >= 4096)
                    throw new Error('Invalid resource path length');
                if (!(typeof size === 'number' && size >= 0 && size <= 9007199254740991 && size === Math.floor(size)))
                    throw new Error('Invalid resource size in manifest');
                lines.push(String(size) + '\t' + path);
            }
            const encoded = new TextEncoder().encode(lines.join('\n'));
            Module['_wa2ManifestBytes'] = encoded;
            return encoded.length;
        } catch (error) {
            console.error('WA2 manifest transfer failed', error);
            delete Module['_wa2ManifestBytes'];
            return -1;
        }
    });
    if (byte_len < 0)
        throw std::runtime_error("Invalid resource manifest");
    std::string payload(static_cast<size_t>(byte_len), '\0');
    if (byte_len > 0) {
        MAIN_THREAD_EM_ASM({
            const bytes = Module['_wa2ManifestBytes'];
            delete Module['_wa2ManifestBytes'];
            if (bytes) new Uint8Array(wasmMemory.buffer, $0 >>> 0, $1).set(bytes);
        }, payload.data(), byte_len);
    } else {
        MAIN_THREAD_EM_ASM({ delete Module['_wa2ManifestBytes']; });
    }
    ManifestEntry tree;
    int index = 0;
    size_t pos = 0;
    const std::string_view payload_view(payload);
    while (pos < payload_view.size()) {
        const size_t eol = payload_view.find('\n', pos);
        const std::string_view line = payload_view.substr(pos, eol == payload_view.npos ? payload_view.size() - pos : eol - pos);
        const size_t tab = line.find('\t');
        if (tab == line.npos || tab == 0 || tab + 1 >= line.size())
            throw std::runtime_error("Malformed resource manifest entry");
        off_t size = 0;
        for (char c : line.substr(0, tab)) {
            if (c < '0' || c > '9') throw std::runtime_error("Invalid resource size in manifest");
            size = size * 10 + (c - '0');
        }
        add_entry(tree, line.substr(tab + 1), index++, size);
        if (eol == payload_view.npos) break;
        pos = eol + 1;
    }
    auto* resources = wasmfs::wasmFS.addBackend(std::make_unique<ResourceBackend>(tree));
    if (wasmfs_create_directory("/wa2", 0555, reinterpret_cast<::backend_t>(resources)) != 0)
        throw std::runtime_error("Could not mount game resources");
    auto* opfs = wasmfs_create_opfs_backend();
    if (!opfs || wasmfs_create_directory("/saves", 0700, opfs) != 0)
        throw std::runtime_error("Could not mount persistent game storage");
}

bool observes_game_saves() {
    return MAIN_THREAD_EM_ASM_INT({ return typeof Module['wa2SavePublished'] === 'function'; });
}

std::function<void()> capture_game_save(const std::filesystem::path& root, const std::filesystem::path& path) {
    auto canonical = cloud_save_path(root, path);
    if (canonical.empty()) return {};
    if (!MAIN_THREAD_EM_ASM_INT({
        try { return +(Module['wa2CloudCaptureEnabled']?.() ?? true); }
        catch (error) { console.error('WA2 save publication unavailable', error); return 0; }
    })) return {};
    // The writer still owns the OPFS access handle. WasmFS shares it with this
    // temporary read descriptor, preventing another tab from replacing bytes.
    constexpr auto max_size = 64 * 1024 * 1024;
    std::ifstream stream(path, std::ios::binary | std::ios::ate);
    const std::streamoff size = stream.tellg();
    if (size <= 0 || size > max_size || !complete_save_file(stream, canonical, static_cast<std::size_t>(size))) return {};
    std::vector<std::uint8_t> bytes(static_cast<std::size_t>(size));
    if (!stream.seekg(0) || !stream.read(reinterpret_cast<char*>(bytes.data()), size)) return {};
    stream.close();
    if (stream.fail()) return {};
    return [canonical = std::move(canonical), bytes = std::move(bytes)] {
        MAIN_THREAD_EM_ASM({
            try {
                const path = UTF8ToString($0);
                const bytes = new Uint8Array(wasmMemory.buffer, $1 >>> 0, $2).slice();
                Module['wa2SavePublished']?.(path, bytes);
            } catch (error) {
                console.error('WA2 save publication failed', error);
            }
        }, canonical.c_str(), bytes.data(), bytes.size());
    };
}
}
