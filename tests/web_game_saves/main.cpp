// Invoke the shared save and restore routines with owned, synthetic state.
// Only the test-generated script PAK is mounted. No frame, window or sound device is created.
#include "../../platform/web/game-files.hpp"
#include "../../platform/web/story-position.hpp"
#include "../../platform/compat/save_files.hpp"
#include "../../platform/compat/resource_mount.hpp"
#include "../../recompiled/process.hpp"
#include "../../recompiled/save_read_scope.hpp"
#include <emscripten/em_asm.h>
#include <emscripten/threading.h>
#include <algorithm>
#include <array>
#include <cstdio>
#include <filesystem>
#include <fcntl.h>
#include <iostream>
#include <fstream>
#include <map>
#include <unistd.h>

namespace {
using wr::U32;
namespace compat = wa2::platform::compat;
constexpr U32 scriptSize = 0xd190, filePrefix = 0x134d4, scriptBytes = 12 + 5 * scriptSize;
constexpr U32 header = 0xa4e5c0, preview = header + 88, vmPtr = 0xa3a158;
constexpr U32 vars = 0xbc1640, varsCount = 0xbc6640, testedVar = vars + 2 * 20 + 8;

void require(bool ok, const char* message) { if (!ok) throw std::runtime_error(message); }
void put(wr::Memory& ram, U32 at, const std::string& value) {
    ram.copy_in(at, {reinterpret_cast<const std::uint8_t*>(value.c_str()), value.size() + 1});
}
U32 kernel(wr::Process& p, const char* name, std::initializer_list<U32> args) {
    return p.callback(p.resolve("kernel32.dll", name), {args.begin(), args.size()});
}
auto thumbnail(unsigned marker) {
    std::array<std::uint8_t, 128 * 128 * 4> rgba;
    for (unsigned i = 0; i < rgba.size(); ++i) rgba[i] = std::uint8_t((i / 97) ^ (i * 13) ^ marker);
    return rgba;
}
void scriptVariables(wr::Process& p) {
    // The original writer obtains the title's two story fields by name and
    // serializes the variable bank by name, type and value.
    const std::array<U32, 3> names{0x4a1df4, 0x4a3094, p.put_string("WEB_SAVE_FIXTURE")};
    p.memory.store(varsCount, names.size(), 32);
    for (unsigned i = 0; i < names.size(); ++i) {
        p.memory.store(vars + i * 20, names[i], 32);
        p.memory.store(vars + i * 20 + 4, 3, 8);
        p.memory.store(vars + i * 20 + 8, 0, 32);
    }
}
using Bytes = std::vector<std::uint8_t>;
void word(Bytes& buffer, std::size_t at, U32 value) {
    for (unsigned i = 0; i < 4; ++i) buffer.at(at + i) = std::uint8_t(value >> (8 * i));
}
Bytes functionCatalogue(unsigned first, unsigned end) {
    Bytes bytes(4 + (end - first) * 120);
    word(bytes, 0, first);
    for (unsigned i = first; i < end; ++i) {
        const auto at = 4 + (i - first) * 120;
        bytes[at] = 'f';
        word(bytes, at + 36, 3);
    }
    return bytes;
}
void attachScript(wr::Process& p, const wr::Image& image) {
    // Minimal normal script resources; the restore must resolve names and
    // reload the saved script, but must never enter its instruction loop.
    std::string globals;
    for (U32 name : {0x4a1df4, 0x4a3094}) {
        const auto offset = image.offset(name, 64).value();
        const auto start = image.bytes.begin() + offset;
        const auto end = std::find(start, start + 64, 0);
        require(end != start + 64, "unterminated image variable name");
        globals += "3," + std::string(start, end) + ",0\r\n";
    }
    globals += "3,WEB_SAVE_FIXTURE,0\r\n";
    Bytes code{'L','S','C','R'}; code.resize(36);
    for (auto [at, value] : {std::pair{4,20}, {8,1}, {12,0}, {16,20}, {20,0}, {24,1}, {28,0}, {32,1}})
        word(code, at, value);
    const std::map<std::string, Bytes> entries{{"Global.vrb", {globals.begin(),globals.end()}},
        {"LFScriptFunc.fnc",functionCatalogue(0,200)}, {"LFScriptFuncEx.fnc",functionCatalogue(200,239)},
        {"1001.bnr",std::move(code)}, {"1001.txt",{'t',','}}};
    Bytes pak(16 + entries.size() * 44);
    std::memcpy(pak.data(), "KCAP", 4); word(pak, 12, entries.size());
    unsigned directory = 16;
    for (const auto& [name, data] : entries) {
        std::memcpy(pak.data() + directory + 4, name.data(), name.size());
        word(pak, directory + 36, pak.size());
        word(pak, directory + 40, data.size());
        pak.insert(pak.end(), data.begin(), data.end());
        directory += 44;
    }
    std::filesystem::create_directory("/fixture");
    std::ofstream out("/fixture/ck-gal.pak", std::ios::binary);
    out.write(reinterpret_cast<const char*>(pak.data()), pak.size());
    out.close(); require(bool(out), "fixture archive write");
    compat::install_resource_mount(p, compat::local_resource_mount("/fixture"));
}
void seedVm(wr::Process& p, U32 marker) {
    const auto vm = p.allocate_bytes(scriptSize);
    p.memory.store(vmPtr, vm, 32);
    p.memory.store(vm + 4, 20, 32); p.memory.store(vm + 8, 1, 32);
    p.memory.store(vm + 0x40c, 20, 32); p.memory.store(vm + 0x80c, 1, 32);
    p.memory.store(vm + 0x8cac, marker == 29 ? 28 : 20, 32);
    put(p.memory, vm + 0xcef8, "1001");
    put(p.memory, vm + 0xcf3c, "ck-gal");
}
void writeSlot(wr::Process& p, U32 slot, U32 marker) {
    seedVm(p, marker);
    p.memory.store(testedVar, marker, 32);
    p.memory.store(0x4be4cc, 0x4000 + marker, 32);
    p.memory.copy_in(0xa61a98, thumbnail(marker));
    p.callback(0x424400, std::array<U32, 1>{slot}, false);
}
void readSlot(wr::Process& p, U32 slot, const char* name, U32 marker) {
    auto& ram = p.memory;
    require(p.callback(0x4234c0, std::array<U32, 6>{slot,0,0,0,0,0}, false) == 1,
            "AOT preview reader did not find the slot");
    require(ram.load(header, 32) == 2, "wrong manual-save format");
    auto actual = thumbnail(0);
    ram.copy_out(preview, actual);
    require(actual == thumbnail(marker), "AOT preview differs from source pixels");
    const auto path = p.put_string(std::string("C:\\WinRecomp\\") + name);
    const auto handle = kernel(p, "CreateFileA", {path,0x80000000,7,0,3,128,0});
    require(handle != 0xffffffffu, "slot failed to reopen");
    const auto count = kernel(p, "GetFileSize", {handle,0});
    require(kernel(p, "CloseHandle", {handle}) == 1 && count > filePrefix + scriptBytes &&
            count < filePrefix + scriptBytes + 4096, "script trailer not written");
    const auto data = p.allocate_bytes(count);
    require(p.callback(0x44c4c0, std::array<U32, 3>{path,data,count}, false) == count,
            "AOT file reader failed to read a complete save");
    require(ram.load(data + (0xa5f660 - header) + 0x110c, 32) == 0x4000 + marker,
            "saved scene field differs");
    require(ram.load(data + filePrefix, 32) == 0x30302e31 &&
            ram.load(data + filePrefix + 8, 32) == scriptBytes, "wrong saved VM record");
    const auto variableData = data + filePrefix + scriptBytes;
    require(ram.load(variableData, 32) == count - filePrefix - scriptBytes, "incomplete variable bank");
    ram.store(testedVar, 0xc001d00d, 32);
    ram.store(0x4be4cc, 0, 32);
    // The game's load command reads the preview and the scene block, then
    // rebuilds the VM from its script archive and restores typed variables.
    p.callback(0x4244b0, std::array<U32, 2>{slot, 0}, false);
    require(ram.load(testedVar, 32) == marker && ram.load(0x4be4cc, 32) == 0x4000 + marker,
            "complete AOT restore lost saved state");
    const auto vm = ram.load(vmPtr, 32);
    require(vm && p.read_string(vm + 0xcef8, 64) == "1001" &&
            ram.load(vm + 0x8cac, 32) == (marker == 29 ? 28u : 20u),
            "AOT restore did not resume the selected script position");
}
unsigned checkPcPreviews(wr::Process& p, const std::filesystem::path& root) {
    const auto bank = root / "Documents" / "Leaf" / "WHITE ALBUM2";
    unsigned checked = 0;
    // This phase opens only the copies imported into the temporary OPFS profile.
    // The shared reader places the original header and thumbnail in consecutive blocks.
    for (unsigned i = 0; i <= 100; ++i) {
        char name[16] = "save_Q.sav";
        if (i < 100) std::snprintf(name, sizeof(name), "save_%02u.sav", i);
        if (!std::filesystem::exists(bank / name)) continue;
        std::array<std::uint8_t, 88 + 128 * 128 * 4> expected{}, loaded{};
        std::ifstream input(bank / name, std::ios::binary);
        require(bool(input.read(reinterpret_cast<char*>(expected.data()), expected.size())), "Incomplete PC slot preview");
        const auto slot = i == 100 ? 0xffffffffu : i;
        require(p.callback(0x4234c0, std::array<U32, 6>{slot,0,0,0,0,0}, false) == 1,
                "AOT preview reader could not read an imported PC slot");
        p.memory.copy_out(header, loaded);
        require(loaded == expected, "AOT PC slot header/thumbnail differ from imported bytes");
        ++checked;
    }
    return checked;
}
void checkStoryPosition(wr::Process& p) {
    // The real full restore above installed this synthetic BNR on the guest heap.
    wa2::web::StoryPosition story;
    auto& m = p.memory;
    const auto vm = m.load(vmPtr, 32);
    const auto code = m.load(vm + 0x810, 32);
    const auto previousChapter = m.load(0x4be4cc, 32);
    const auto previousSkin = m.load(0x4be078, 32);
    m.store(0x4be4cc, 1001, 32);
    m.store(0x4be078, 4, 32);
    story.sample(p);
    story.sample(p); // identical presentation, no new event
    m.store(vm + 0x8cac, 20, 32);
    story.sample(p); // backwards jump, same script image
    Bytes record(scriptSize);
    m.copy_out(vm, record);
    const auto child = p.allocate_bytes(scriptSize);
    m.copy_in(child, record);
    put(m, child + 0xcef8, "child");
    const auto heap = kernel(p, "GetProcessHeap", {});
    const auto child_code = kernel(p, "HeapAlloc", {heap, 0, 36});
    require(child_code != 0, "fixture BNR allocation failed");
    Bytes child_bytes(36);
    m.copy_out(code, child_bytes);
    word(child_bytes, 20, 4); word(child_bytes, 24, 165);
    m.copy_in(child_code, child_bytes);
    m.store(child + 0x810, child_code, 32);
    m.store(child + 0x8cac, 28, 32);
    m.store(child + 0x80c, 2, 32);
    m.store(child + 0x8b34, 1, 32);
    m.store(child + 0x8b38, 4, 32);
    m.store(child + 0x8b3c, 165, 32);
    m.store(child + 0x8b44, 1, 32);
    m.store(vm + 0xd044, child, 32);
    story.sample(p);
    // This address belongs to the same mapped Wasm page as the real script.
    // Its block boundary and an aligned but out-of-range offset both fail closed.
    m.store(child + 0x810, code + 4, 32);
    story.sample(p);
    m.store(child + 0x810, code, 32);
    m.store(child + 0x8cac, 4096, 32);
    story.sample(p);
    m.store(vm + 0xd044, 0, 32);
    m.store(vm + 0x8cac, 28, 32);
    story.sample(p);
    m.store(vmPtr, 0xfffffff0, 32);
    story.sample(p);
    m.store(vmPtr, vm, 32);
    kernel(p, "HeapFree", {heap, 0, child_code});
    m.store(0x4be4cc, previousChapter, 32);
    m.store(0x4be078, previousSkin, 32);
    for (unsigned attempt = 0; attempt < 200; ++attempt) {
        if (MAIN_THREAD_EM_ASM_INT({ return Module['wa2StoryEventCount'](); }) >= 6) return;
        emscripten_thread_sleep(10);
    }
    throw std::runtime_error("No complete sequence of AOT story position events");
}
void setting(wr::Process& p, const char* filename, const char* key, unsigned expected, bool write) {
    const auto section = p.put_string("DEFAULT"), setting = p.put_string(key), file = p.put_string(filename);
    if (write) require(kernel(p,"WritePrivateProfileStringA",{section,setting,p.put_string(std::to_string(expected)),file}) == 1,
                       "profile write failed");
    require(kernel(p,"GetPrivateProfileIntA",{section,setting,9876,file}) == expected,
            "profile value differs");
}

void checkSavePublication(wr::Process& p) {
    const auto buffer = p.allocate_bytes(8);
    p.memory.store(buffer, 0x41, 8);
    auto open = [&](U32 path) {
        const auto handle = kernel(p, "CreateFileA", {path,0x40000000,7,0,2,128,0});
        require(handle != 0xffffffffu, "could not create publication fixture");
        return handle;
    };
    auto write = [&](U32 handle) { return kernel(p, "WriteFile", {handle,buffer,1,buffer+4,0}); };
    auto close = [&](U32 handle) { return kernel(p, "CloseHandle", {handle}); };
    auto remove = [&](U32 path) { require(kernel(p, "DeleteFileA", {path}) == 1, "could not remove publication fixture"); };

    const auto system = p.put_string("Sys.sav");
    const auto systemHandle = open(system);
    require(write(systemHandle) == 1 && kernel(p, "SetFilePointer", {systemHandle,0x80000,0,0}) == 0x80000 &&
            kernel(p, "SetEndOfFile", {systemHandle}) == 1 && close(systemHandle) == 1, "system save publication failed");
    remove(system);

    const auto setting = p.put_string("default.ini");
    const auto settingHandle = open(setting);
    require(write(settingHandle) == 1 && close(settingHandle) == 1, "configuration fixture write failed");
    remove(setting);

    const auto disabled = p.put_string("save_97.sav");
    MAIN_THREAD_EM_ASM({ Module['wa2EnableTestCapture'](false); });
    const auto disabledHandle = open(disabled);
    require(write(disabledHandle) == 1 && close(disabledHandle) == 1, "disabled fixture write failed");
    MAIN_THREAD_EM_ASM({ Module['wa2EnableTestCapture'](true); });
    remove(disabled);

    const auto failed = p.put_string("save_98.sav");
    const auto failedHandle = open(failed);
    require(write(failedHandle) == 1, "failed-write fixture did not begin writing");
    auto& failing = p.state().files.at(failedHandle);
    require(std::fclose(failing.stream) == 0, "failed-write fixture stream did not close");
    failing.stream = std::fopen(failing.path.c_str(), "rb");
    require(failing.stream && write(failedHandle) == 0 && close(failedHandle) == 1, "failed-write fixture did not fail on write");
    remove(failed);

    const auto unflushed = p.put_string("save_96.sav");
    const auto unflushedHandle = open(unflushed);
    auto& buffered = p.state().files.at(unflushedHandle);
    require(write(unflushedHandle) == 1 && std::fclose(buffered.stream) == 0, "flush fixture did not begin writing");
    const auto readDescriptor = ::open(buffered.path.c_str(), O_RDONLY);
    buffered.stream = readDescriptor < 0 ? nullptr : fdopen(readDescriptor, "wb");
    std::array<char, 1024> stdioBuffer{};
    require(buffered.stream && std::setvbuf(buffered.stream, stdioBuffer.data(), _IOFBF, stdioBuffer.size()) == 0 &&
            std::fputc('B', buffered.stream) == 'B', "flush fixture did not buffer output on the replaced read-only descriptor");
    require(close(unflushedHandle) == 0 && p.last_error == 6, "failed publication flush did not preserve CloseHandle error");
    remove(unflushed);

    const auto unclosed = p.put_string("save_99.sav");
    const auto unclosedHandle = open(unclosed);
    require(write(unclosedHandle) == 1 && ::close(fileno(p.state().files.at(unclosedHandle).stream)) == 0 &&
            close(unclosedHandle) == 0, "failed-close fixture did not fail on close");
    remove(unclosed);
}
}

int main(int argc, char** argv) {
    try {
        const auto phase = argc == 2 ? std::string(argv[1]) : "";
        require(phase == "write" || phase == "update" || phase == "read" || phase == "pc-preview", "unknown phase");
        wa2::web::mount_game_files();
        wr::ProcessOptions options;
        options.data_root = "/saves/wa2-main";
        options.allow_file_write = true;
        std::filesystem::create_directories(options.data_root);
        wa2::aot::Runtime runtime(options);
        auto& p = runtime.process();
        p.state().mutable_files = compat::save_files(compat::local_files(options.data_root), false,
            wa2::aot::traced_save_read_scope(p), wa2::aot::save_index_read_ahead(p),
            wa2::aot::save_list_metadata_read(p), wa2::aot::save_page_preview_read_ahead(p));
        if (wa2::web::observes_game_saves()) p.state().prepare_mutable_file_close = [root = options.data_root](const auto& path) {
            return wa2::web::capture_game_save(root, path);
        };
        const auto image = wa2::aot::initial_image();
        attachScript(p, image);
        runtime.load(image);
        // The game startup normally initializes the CRT process heap and
        // thread-local locale before any save/restore method does formatting.
        require(p.callback(0x485d54, std::array<U32, 1>{1}, false) != 0, "CRT heap initialization failed");
        require(p.callback(0x47bbc8, {}, false) != 0, "CRT thread initialization failed");
        put(p.memory, 0xa39d28, "C:\\WinRecomp");
        if (phase == "pc-preview") {
            const auto count = checkPcPreviews(p, options.data_root);
            MAIN_THREAD_EM_ASM({ Module['wa2PcPreviewed']($0); Module['wa2SaveTest'](null); }, count);
            return 0;
        }
        put(p.memory, 0x4d2d3c, "Synthetic save slot");
        scriptVariables(p);
        // The four voice channels are idle until a sound device owns a voice.
        for (unsigned n = 0; n < 4; ++n) p.memory.store(0xa390c8 + 0x38 * n, 0xffffffffu, 32);
        if (phase != "write") {
            readSlot(p, 17, "save_17.sav", phase == "update" ? 41 : 83);
            readSlot(p, 0xffffffffu, "save_Q.sav", 29);
            checkStoryPosition(p);
            setting(p,"System.ini","bgm_vol",phase == "update" ? 52 : 21,false);
            setting(p,"System.ini","se_vol",37,false);
            setting(p,"D3D.ini","width",1280,false);
        }
        if (phase == "write") {
            writeSlot(p, 17, 13);
            writeSlot(p, 17, 41);
            writeSlot(p, 0xffffffffu, 29);
            setting(p,"System.ini","se_vol",37,true);
            setting(p,"System.ini","bgm_vol",52,true);
            setting(p,"D3D.ini","width",1280,true);
            checkSavePublication(p);
        } else if (phase == "update") {
            writeSlot(p, 17, 83);
            setting(p,"System.ini","bgm_vol",21,true);
        }
        MAIN_THREAD_EM_ASM({ Module['wa2SaveTest'](null); });
        return 0;
    } catch (const std::exception& error) {
        MAIN_THREAD_EM_ASM({ Module['wa2SaveTest'](UTF8ToString($0)); }, error.what());
        return 1;
    }
}
