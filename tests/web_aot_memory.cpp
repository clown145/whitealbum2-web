// Owned bytes and a synthetic static function. This target has no game inputs
// or platform/device entry point and also builds with a native C++ compiler.
#include "static_program.hpp"
#include <array>
#include <iostream>

namespace {
namespace aot = wa2::aot;
using wr::Memory;
using wr::U32;
constexpr U32 codePage = 0x401000, highPage = 0xfffff000, stackPage = 0x500000;
constexpr U32 rw = Memory::Read | Memory::Write, rx = Memory::Read | Memory::Execute;

void check(bool value, const char* message) {
    if (!value) throw std::runtime_error(message);
}
template<class F> void expectFault(wr::FaultKind kind, U32 address, F run) {
    try { run(); }
    catch (const wr::GuestFault& e) {
        check(e.kind == kind && e.address == address, "unexpected guest fault kind or address");
        return;
    }
    throw std::runtime_error("missing guest fault");
}

// MOV EAX,[ECX]; ADD EAX,1; MOV [EDX],EAX; RET. The instruction bytes are
// verified as data, while StaticProgram invokes this compiled C++ function.
constexpr std::array<std::uint8_t, 8> code{0x8b,0x01,0x83,0xc0,0x01,0x89,0x02,0xc3};
void addOne(wr::Cpu& cpu, Memory& memory, aot::Scope& scope, std::uint64_t&, bool, U32) {
    cpu.r[wr::EAX] = wr::add(cpu, scope.load<32>(cpu.r[wr::ECX]), 1, 32);
    scope.store<32>(cpu.r[wr::EDX], cpu.r[wr::EAX]);
    cpu.eip = wr::pop(cpu, memory);
}
const std::array<aot::CodeSpan, 1> spans{{{codePage, code}}};
const std::array<aot::Function, 1> functions{{{codePage, addOne, spans, {}}}};
aot::Location locate(U32 address) noexcept {
    return address == codePage ? aot::Location{&functions[0], 0} : aot::Location{};
}

void checkPages(Memory& memory) {
    memory.reserve(highPage - Memory::PAGE, 2 * Memory::PAGE);
    memory.commit(highPage - Memory::PAGE, Memory::PAGE, rw);
    memory.store(highPage - 2, 0xbbaa, 16);
    expectFault(wr::FaultKind::memory, highPage, [&] { memory.store(highPage - 2, 0, 32); });
    check(memory.load(highPage - 2, 16) == 0xbbaa, "partial write across an uncommitted page");
    memory.commit(highPage, Memory::PAGE, rw);
    {
        auto scope = memory.execution_scope();
        check(scope.linear_base() == nullptr, "expected sparse backing");
        const auto* table = scope.native_pages()[highPage >> 22];
        check(table != nullptr, "missing high page table");
        const auto& page = (*table)[1023];
        check(page.data && page.length == Memory::PAGE && page.permissions == rw,
              "invalid typed native page descriptor");
        scope.store<32>(highPage - 2, 0x44332211);
        check(page.data[0] == 0x33 && scope.load<32>(highPage - 2) == 0x44332211,
              "high-page little-endian crossing");
        scope.store<8>(0xffffffffu, 0x7d);
        check(scope.load<8>(0xffffffffu) == 0x7d, "lost final guest byte");
        expectFault(wr::FaultKind::memory, 0xffffffffu, [&] { scope.store<16>(0xffffffffu, 0); });
        check(scope.load<8>(0xffffffffu) == 0x7d, "wrapping store changed the last guest byte");
    }
    memory.protect(highPage, Memory::PAGE, Memory::Read);
    expectFault(wr::FaultKind::memory, highPage, [&] { memory.store(highPage - 2, 0, 32); });
    check(memory.load(highPage - 2, 32) == 0x44332211, "partial write across a protected page");
    memory.decommit(highPage, Memory::PAGE);
    expectFault(wr::FaultKind::memory, highPage, [&] { memory.load(highPage, 8); });
    memory.commit(highPage, Memory::PAGE, rw);
    check(memory.load(highPage, 32) == 0, "recommitted sparse page was not cleared");
}

void checkStaticFunction(Memory& memory) {
    memory.map(codePage, Memory::PAGE, rx);
    memory.initialize(codePage, code);
    memory.map(stackPage, Memory::PAGE, rw);
    aot::StaticProgram program(memory, functions, locate);
    wr::Cpu cpu;
    cpu.eip = codePage;
    cpu.r[wr::ESP] = stackPage + 80;
    cpu.r[wr::ECX] = highPage - 2;
    cpu.r[wr::EDX] = highPage + 16;
    memory.store(cpu.r[wr::ESP], 0xf0001234, 32);
    memory.store(cpu.r[wr::ECX], 0xffffffffu, 32);
    memory.store(cpu.r[wr::EDX], 0x77777777, 32);
    check(program.invoke(cpu), "known static target did not execute");
    check(cpu.eip == 0xf0001234 && cpu.r[wr::ESP] == stackPage + 84, "static return ABI");
    check(cpu.r[wr::EAX] == 0 && (cpu.flags & (wr::ZF | wr::CF)) == (wr::ZF | wr::CF) &&
          memory.load(cpu.r[wr::EDX], 32) == 0, "static arithmetic or high destination");
    check(!program.invoke(cpu), "accepted unknown indirect target");
    const std::array<std::uint8_t, 1> changed{0x90};
    memory.initialize(codePage, changed);
    expectFault(wr::FaultKind::unsupported, codePage, [&] { program.verify(codePage); });
}
}

int main() {
    try {
        Memory memory;
#if defined(__wasm__) || SIZE_MAX <= UINT32_MAX
        check(!memory.enable_linear_memory(), "unavailable native arena was selected");
#endif
        checkPages(memory);
        checkStaticFunction(memory);
        std::cout << "PASS shared AOT sparse guest memory, high addresses and static dispatch ("
                  << sizeof(void*) * 8 << "-bit host)\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
