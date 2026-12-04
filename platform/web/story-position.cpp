#include "story-position.hpp"
#include <emscripten/em_asm.h>
#include <winrecomp/process.hpp>
#include <winrecomp/win32_state.hpp>
#include <array>
#include <bit>
#include <limits>
#include <new>
#include <vector>

namespace wa2::web {
namespace {
using wr::U32;
constexpr U32 root_vm = 0xa3a158;
constexpr U32 max_code = 4 * 1024 * 1024;

// The shared image loader 0x437310 allocates the actual expanded byte count
// on a Win32 heap. The sibling archive loader can append one NUL. Use the
// live requested size, never the containing Wasm page or rounded capacity.
U32 script_length(wr::Process& p, U32 code) {
    for (const auto& [_, heap] : p.state().heaps) {
        const auto block = heap.blocks.find(code);
        if (block == heap.blocks.end()) continue;
        auto size = block->second.size;
        if (size < 12 || size > max_code + 1 ||
            std::uint64_t(code) + size > (std::uint64_t(1) << 32)) return 0;
        if (size % 4 == 1 && p.memory.load(code + size - 1, 8) == 0) --size;
        return size % 4 == 0 && size <= max_code ? size : 0;
    }
    return 0;
}
}

StoryPosition::StoryPosition() {
    // A new private channel per game instance. The sender runs on the
    // application pthread; the DOM receives a JS-owned script image.
    std::array<char, 64> name{};
    if (!MAIN_THREAD_EM_ASM_INT({
        try {
            if (typeof Module['wa2StoryPosition'] !== 'function' ||
                typeof BroadcastChannel !== 'function') return 0;
            const name = 'wa2-story-' + crypto.randomUUID();
            const receiver = new BroadcastChannel(name);
            receiver.onmessage = event => {
                try { Module['wa2StoryPosition'](event.data); }
                catch (error) { console.warn('WA2 story hint failed', error); }
            };
            receiver.onmessageerror = () => {
                try { Module['wa2StoryPosition'](null); } catch {}
            };
            Module['wa2StoryReceiver'] = receiver;
            stringToUTF8(name, $0, $1);
            return 1;
        } catch { return 0; }
    }, name.data(), name.size())) return;
    enabled_ = EM_ASM_INT({
        try {
            Module['wa2StorySender'] = new BroadcastChannel(UTF8ToString($0));
            return 1;
        } catch { return 0; }
    }, name.data());
    if (!enabled_) MAIN_THREAD_EM_ASM({
        Module['wa2StoryReceiver'].close(); delete Module['wa2StoryReceiver'];
    });
}

StoryPosition::~StoryPosition() {
    if (!enabled_) return;
    EM_ASM({ Module['wa2StorySender']?.close(); delete Module['wa2StorySender']; });
    MAIN_THREAD_EM_ASM({
        const receiver = Module['wa2StoryReceiver'];
        if (receiver) {
            receiver.onmessage = null;
            receiver.onmessageerror = null;
            receiver.close();
            delete Module['wa2StoryReceiver'];
            try { Module['wa2StoryPosition'](null); }
            catch (error) { console.warn('WA2 story hint reset failed', error); }
        }
    });
}

void StoryPosition::invalidate() {
    if (!last_) return;
    last_.reset();
    EM_ASM({ try { Module['wa2StorySender'].postMessage(null); } catch {} });
}

void StoryPosition::sample(wr::Process& p) {
    if (!enabled_) return;
    try {
        auto& m = p.memory;
        U32 vm = m.load(root_vm, 32);
        for (unsigned depth = 0; ; ++depth) {
            // The original script save layout contains five caller/child VMs.
            if (!vm || vm > std::numeric_limits<U32>::max() - 0xd190 || depth >= 5 ||
                m.load(vm + 0xd048, 32)) return invalidate();
            const auto child = m.load(vm + 0xd044, 32);
            if (!child) break;
            vm = child;
        }
        const auto state = m.load(vm + 0x80c, 32);
        const auto code = m.load(vm + 0x810, 32);
        if ((state != 1 && state != 2) || !code) return invalidate();
        const auto length = script_length(p, code);
        if (!length || m.load(code, 32) != 0x5243534c) return invalidate(); // LSCR
        const auto labels = m.load(code + 8, 32);
        const auto offset = m.load(vm + 0x8cac, 32);
        if (labels > 256 || offset % 4 || offset < 12 + labels * 8 || offset >= length)
            return invalidate();
        const auto scene = p.read_string(vm + 0xcef8, 64);
        const auto group = p.read_string(vm + 0xcf3c, 256);
        if (scene.empty() || group.empty()) return invalidate();
        const auto pending = m.load(vm + 0x8b34, 32);
        std::int32_t command = -1;
        if (pending) {
            const auto id = m.load(vm + 0x8b3c, 32);
            if (state != 2 || m.load(vm + 0x8b38, 32) != 4 || !m.load(vm + 0x8b44, 32) ||
                id >= 512 || offset < 12 + labels * 8 + 8 ||
                m.load(code + offset - 8, 32) != 4 || m.load(code + offset - 4, 32) != id)
                return invalidate();
            command = static_cast<std::int32_t>(id);
        }
        const auto signed_word = [&](U32 address){ return std::bit_cast<std::int32_t>(m.load(address, 32)); };
        const auto override_chapter = signed_word(0x4be4cc);
        // 0x40eda0 resolves the voice chapter/offset and default speaker;
        // the T command's 0x401870 stores the selected visual time mode.
        Position next{{vm, code, length, scene, group, p.state().current_directory}, offset, command,
            override_chapter == -1 ? signed_word(0xa391e0) : override_chapter,
            signed_word(0xa391ec), signed_word(0x5218ac), signed_word(0x4d313c),
            signed_word(0x4be078)}; // win_color from the original settings reader/writer
        if (last_ && *last_ == next) return;
        std::vector<std::uint8_t> bytes;
        if (!last_ || last_->identity != next.identity) {
            bytes.resize(length);
            m.copy_out(code, bytes);
        }
        const auto sent = EM_ASM_INT({
            try {
                const snapshot = ({
                    scene: UTF8ToString($0), group: UTF8ToString($1), directory: UTF8ToString($11), offset: $2 >>> 0,
                    command: $3 < 0 ? null : $3, continuation: $3 >= 0,
                    voiceChapter: $4 < 0 || $4 > 9999 ? null : $4, voiceOffset: $5,
                    timeMode: $6 < 0 || $6 > 9 ? null : $6,
                    speaker: $7 < 0 || $7 > 99 ? null : $7,
                    skin: $10 < 0 || $10 > 9 ? null : $10
                });
                if ($9) {
                    // BroadcastChannel recipients can be in a different agent
                    // cluster. Send ordinary bytes with structured clone.
                    snapshot.bytes = new Uint8Array($9);
                    snapshot.bytes.set(HEAPU8.subarray($8 >>> 0, ($8 >>> 0) + $9));
                }
                Module['wa2StorySender'].postMessage(snapshot);
                return 1;
            } catch { return 0; }
        }, scene.c_str(), group.c_str(), offset, command, next.chapter, next.voice_offset,
            next.time, next.speaker, bytes.data(), bytes.size(), next.skin, next.identity.directory.c_str());
        if (sent) last_ = std::move(next);
        else invalidate();
    } catch (const wr::GuestFault&) {
        invalidate();
    } catch (const std::bad_alloc&) {
        invalidate();
    }
}
}
