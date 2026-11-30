#include "file_io.hpp"
#include "resource_archive.hpp"
#include <winrecomp/hash.hpp>
#include <algorithm>
#include <array>
#include <filesystem>
#include <iostream>
#include <regex>

namespace fs = std::filesystem;
namespace resources = wa2::resource;
namespace {
constexpr unsigned smallStored = 256 * 1024;
constexpr unsigned maxStored = 8 * 1024 * 1024;
constexpr unsigned maxDecoded = 16 * 1024 * 1024;

// Observe the byte extents the shared parser itself consults. KCAP and LAC
// have different directory widths and compressed member prefixes.
class ObservedSource final : public resources::Source {
    std::shared_ptr<resources::Source> file_;
public:
    std::uint64_t start, end{};
    explicit ObservedSource(std::shared_ptr<resources::Source> file)
        : file_(std::move(file)), start(file_->size()) {}
    std::uint64_t size() const override { return file_->size(); }
    void read_at(std::uint64_t offset, std::span<std::uint8_t> bytes) override {
        file_->read_at(offset, bytes);
        if (!bytes.empty()) {
            start = std::min(start, offset);
            end = std::max(end, offset + bytes.size());
        }
    }
    void reset() { start = size(); end = 0; }
};

std::size_t select(const resources::Archive& archive, resources::Source& file,
                   std::uint64_t directoryEnd) {
    const auto members = archive.members();
    const bool compressed = std::any_of(members.begin(), members.end(),
        [](const auto& member) { return member.compressed; });
    for (const unsigned limit : {smallStored, maxStored}) {
        for (std::size_t index = 0; index < members.size(); ++index) {
            const auto& member = members[index];
            if (member.compressed != compressed || !member.stored_size || member.stored_size > limit)
                continue;
            const auto storedBytes = std::uint64_t(member.stored_size) + (compressed && archive.is_kcap() ? 4 : 0);
            if (directoryEnd + storedBytes >= file.size()) continue;
            if (compressed) {
                // Inspect only the declared expanded length before allocating.
                std::array<std::uint8_t, 4> header{};
                file.read_at(member.offset, header);
                const auto expanded = std::uint32_t(header[0]) | (std::uint32_t(header[1]) << 8) |
                    (std::uint32_t(header[2]) << 16) | (std::uint32_t(header[3]) << 24);
                if (!expanded || expanded > maxDecoded) continue;
            }
            return index;
        }
    }
    throw std::runtime_error("No bounded nonempty sample can be checked without reading the whole PAK");
}

void describe(const fs::path& root, const std::string& path) {
    // Only root and IC are game archive namespaces. Reject links before open.
    static const std::regex pakName(R"(^(IC/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[Pp][Aa][Kk]$)");
    if (!std::regex_match(path, pakName)) throw std::runtime_error("Invalid copied PAK path");
    if (path.starts_with("IC/") && !fs::is_directory(fs::symlink_status(root / "IC")))
        throw std::runtime_error("IC must be a real directory in the copy");
    const auto copy = root / path;
    if (!fs::is_regular_file(fs::symlink_status(copy)))
        throw std::runtime_error("Expected a regular copied PAK file");
    auto file = wa2::platform::open_resource_file(copy);
    auto observed = std::make_shared<ObservedSource>(file);
    auto archive = resources::Archive::open(observed);
    if (observed->start != 0) throw std::runtime_error("Directory did not start at offset zero");
    const auto directoryEnd = observed->end;
    const auto index = select(archive, *file, directoryEnd);
    const auto& member = archive.members()[index];
    observed->reset();
    const auto bytes = archive.load(index, maxDecoded);
    if (observed->start < directoryEnd || observed->start >= observed->end)
        throw std::runtime_error("Invalid observed payload bounds");
    std::string nameHex;
    constexpr char digits[] = "0123456789abcdef";
    for (const unsigned char c : member.name) {
        nameHex += digits[c >> 4]; nameHex += digits[c & 15];
    }
    // The path has already been restricted to JSON-safe ASCII.
    std::cout << "{\"path\":\"" << path << "\",\"size\":" << file->size()
              << ",\"count\":" << archive.members().size() << ",\"index\":" << index
              << ",\"nameHex\":\"" << nameHex << "\",\"directoryEnd\":" << directoryEnd
              << ",\"start\":" << observed->start << ",\"endExclusive\":" << observed->end
              << ",\"storedSize\":" << (observed->end - observed->start) << ",\"compressed\":" << (member.compressed ? "true" : "false")
              << ",\"bytes\":" << bytes.size() << ",\"sha256\":\"" << wr::sha256(bytes) << "\"}";
}
}

int main(int argc, char** argv) {
    try {
        if (argc < 3) throw std::runtime_error("Usage: wa2-pak-reference COPY_ROOT PAK [PAK...]");
        const auto root = fs::absolute(argv[1]).lexically_normal();
        if (!fs::is_directory(fs::symlink_status(root)))
            throw std::runtime_error("Expected a directory containing the PAK copies");
        std::cout << '[';
        for (int i = 2; i < argc; ++i) {
            if (i > 2) std::cout << ',';
            try { describe(root, argv[i]); }
            catch (const std::exception& e) { std::cerr << argv[i] << ": "; throw; }
        }
        std::cout << "]\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
