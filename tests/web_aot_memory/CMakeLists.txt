cmake_minimum_required(VERSION 3.20)
project(WebAotMemoryCheck LANGUAGES CXX)

set(root "${CMAKE_CURRENT_SOURCE_DIR}/../..")
add_executable(web-aot-memory
    "../web_aot_memory.cpp"
    "${root}/tools/WindowsRecompTool-main/src/runtime/native_memory.cpp")
target_compile_features(web-aot-memory PRIVATE cxx_std_20)
target_include_directories(web-aot-memory PRIVATE
    "${root}/recompiled" "${root}/tools/WindowsRecompTool-main/include")
if(EMSCRIPTEN)
    target_compile_options(web-aot-memory PRIVATE -msimd128 -fwasm-exceptions)
    target_link_options(web-aot-memory PRIVATE -msimd128 -fwasm-exceptions -sENVIRONMENT=node)
    set_target_properties(web-aot-memory PROPERTIES SUFFIX ".mjs")
endif()
