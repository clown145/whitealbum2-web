#include <emscripten/emscripten.h>
#include <cerrno>
#include <cmath>
#include <cstdio>
#include <memory>
#include <sys/stat.h>
#include <unistd.h>

namespace {
struct CloseFile {
    void operator()(std::FILE* file) const { std::fclose(file); }
};
using File = std::unique_ptr<std::FILE, CloseFile>;
}

// The caller supplies an independent size and endpoint bytes from a synthetic
// fixture. Test the same libc calls used by the AOT host, in a separate module.
extern "C" EMSCRIPTEN_KEEPALIVE const char* wa2_fd_check(
    const char* path, double expectedSize, unsigned first, unsigned last) {
    static_assert(sizeof(off_t) >= 8);
    if (!path || !std::isfinite(expectedSize) || expectedSize < 4 ||
        expectedSize > 9007199254740990.0 || expectedSize != std::floor(expectedSize) ||
        first > 255 || last > 255) return "Invalid synthetic fd test fixture";
    const auto size = static_cast<off_t>(expectedSize);

    File left{std::fopen(path, "rb")}, right{std::fopen(path, "rb")};
    if (!left || !right) return "fopen failed to open two read handles";
    const int a = fileno(left.get()), b = fileno(right.get());
    if (a < 0 || b < 0 || a == b) return "fileno did not return distinct descriptors";
    struct stat info{};
    if (fstat(a, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size != size ||
        (info.st_mode & 0222) != 0) return "fstat returned incorrect type, size or permissions";
    if (lseek(a, 0, SEEK_CUR) != 0 || lseek(b, 0, SEEK_CUR) != 0)
        return "New file handles must start at offset zero";

    unsigned char bytes[2]{};
    if (read(a, bytes, sizeof bytes) != 2 || bytes[0] != first)
        return "Initial descriptor read returned incorrect bytes";
    if (lseek(a, 0, SEEK_CUR) != 2 || lseek(b, 0, SEEK_CUR) != 0)
        return "Two fopen calls must have independent positions";
    if (lseek(b, -1, SEEK_END) != size - 1) return "SEEK_END returned an incorrect offset";
    bytes[1] = 0xb7;
    if (read(b, bytes, sizeof bytes) != 1 || bytes[0] != last || bytes[1] != 0xb7)
        return "Read crossing EOF must return exactly the remaining byte";
    if (read(b, bytes, 1) != 0 || lseek(b, 0, SEEK_CUR) != size)
        return "Read at EOF must return zero without advancing";
    if (lseek(b, 1, SEEK_END) != size + 1 || read(b, bytes, 1) != 0)
        return "Read beyond EOF must return zero";
    if (lseek(a, -1, SEEK_SET) != -1 || errno != EINVAL || lseek(a, 0, SEEK_CUR) != 2)
        return "Invalid seek must preserve the current file offset";
    if (pread(a, bytes, 1, size - 1) != 1 || bytes[0] != last || lseek(a, 0, SEEK_CUR) != 2)
        return "pread must preserve the current file offset";

    if (write(a, bytes, 1) != -1) return "Read-only descriptor accepted write";
    File writable{std::fopen(path, "r+b")};
    if (writable || (errno != EACCES && errno != EROFS && errno != EPERM))
        return "Read-only mount did not reject a writable open";

    // The shared mounted archive also seeks and reads through stdio. Use a
    // fresh handle so its buffering is independent of the descriptor tests.
    File stream{std::fopen(path, "rb")};
    if (!stream || fseeko(stream.get(), -1, SEEK_END) ||
        std::fread(bytes, 1, sizeof bytes, stream.get()) != 1 ||
        bytes[0] != last || !std::feof(stream.get()) || std::ferror(stream.get()))
        return "stdio seek, short read or EOF flag failed";
    if (fseeko(stream.get(), 0, SEEK_SET) || std::feof(stream.get()) ||
        std::fread(bytes, 1, 1, stream.get()) != 1 || bytes[0] != first)
        return "stdio seek must clear EOF and restore reading";
    return "";
}
