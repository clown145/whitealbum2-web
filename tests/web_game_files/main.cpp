#include "../../platform/web/game-files.hpp"
#include <emscripten/em_asm.h>
#include <cstdio>
#include <filesystem>
#include <fcntl.h>
#include <vector>
#include <stdexcept>
#include <string>
#include <thread>
#include <unistd.h>

extern "C" const char* wa2_fd_check(const char*, double, unsigned, unsigned);

int main() {
    try {
        wa2::web::mount_game_files();
        if (!std::filesystem::is_regular_file("/wa2/IC/demo-lac.pak"))
            throw std::runtime_error("Nested manifest entry is missing");
        // Use a concurrent reader as the real streaming audio/video paths do.
        std::string problem;
        std::thread decoder([&problem] {
            problem = wa2_fd_check("/wa2/IC/demo-lac.pak", 2 * 1024 * 1024, 'L', 0);
        });
        const char* large = wa2_fd_check("/wa2/large.pak", 0x100000005LL, 0x5a, 0x5b);
        decoder.join();
        if (*large) throw std::runtime_error(large);
        if (!problem.empty()) throw std::runtime_error(problem);
        std::vector<unsigned char> buffer(1024 * 1024 + 17);
        const int fd = open("/wa2/large.pak", O_RDONLY);
        const auto count = pread(fd, buffer.data(), buffer.size(), 4096);
        if (fd >= 0) close(fd);
        if (count != static_cast<ssize_t>(buffer.size()) || buffer.front() != 0x12 || buffer.back() != 0x34)
            throw std::runtime_error("Large ReadFile request ended at a transport chunk boundary");
        if (unlink("/wa2/IC/demo-lac.pak") == 0) throw std::runtime_error("Resource unlinked");
        const char* save = "/saves/wa2-main/check";
        std::filesystem::create_directories("/saves/wa2-main");
        int previous = 0;
        if (FILE* file = std::fopen(save, "rb")) {
            previous = std::fgetc(file);
            std::fclose(file);
        }
        FILE* file = std::fopen(save, "wb");
        if (!file) throw std::runtime_error("Could not create OPFS save");
        const bool wrote = std::fputc(previous + 1, file) != EOF && std::fflush(file) == 0 && fsync(fileno(file)) == 0;
        if (std::fclose(file) || !wrote) throw std::runtime_error("Could not flush OPFS save");
        MAIN_THREAD_EM_ASM({ Module['wa2TestDone']($0); }, previous);
    } catch (const std::exception& exception) {
        MAIN_THREAD_EM_ASM({ Module['wa2TestDone'](UTF8ToString($0)); }, exception.what());
        return 1;
    }
    return 0;
}
