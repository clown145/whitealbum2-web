cmake_minimum_required(VERSION 3.20)
project(wa2_browser_pak LANGUAGES CXX)
if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure the browser PAK reader with emcmake cmake")
endif()

set(root "${CMAKE_CURRENT_SOURCE_DIR}/../..")
set(site "${CMAKE_CURRENT_BINARY_DIR}/site")
file(MAKE_DIRECTORY "${site}")
foreach(asset IN ITEMS index.html app.mjs style.css worker.mjs remote-fs.mjs pak-bridge.mjs pak-io-worker.mjs)
    configure_file("${CMAKE_CURRENT_SOURCE_DIR}/${asset}" "${site}/${asset}" COPYONLY)
endforeach()
foreach(asset IN ITEMS remote-pak.mjs bgm-read-ahead.mjs kcap-read-ahead.mjs opfs-cache.mjs)
    configure_file("${root}/platform/web/${asset}" "${site}/${asset}" COPYONLY)
endforeach()

add_executable(pak-module
    pak-reader.cpp
    "${root}/engine/resource_archive.cpp"
    "${root}/platform/resource_fd.cpp"
)
target_compile_features(pak-module PRIVATE cxx_std_20)
target_include_directories(pak-module PRIVATE "${root}/engine" "${root}/platform")
target_compile_options(pak-module PRIVATE -fexceptions)
target_link_options(pak-module PRIVATE
    --no-entry -fexceptions -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker
    -sALLOW_MEMORY_GROWTH=1 -sFORCE_FILESYSTEM=1
    "-sEXPORTED_RUNTIME_METHODS=FS,ccall,UTF8ToString,HEAPU8"
)
set_target_properties(pak-module PROPERTIES SUFFIX ".mjs" RUNTIME_OUTPUT_DIRECTORY "${site}")

# Keep the browser's standalone libc contract test outside the published site.
set(fd_check "${CMAKE_CURRENT_BINARY_DIR}/fd-check")
file(MAKE_DIRECTORY "${fd_check}")
configure_file("${root}/tests/web_pak_fd_worker.mjs" "${fd_check}/web_pak_fd_worker.mjs" COPYONLY)
add_executable(web-pak-fd-check EXCLUDE_FROM_ALL "${root}/tests/web_pak_fd.cpp")
target_compile_features(web-pak-fd-check PRIVATE cxx_std_20)
target_link_options(web-pak-fd-check PRIVATE
    --no-entry -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker
    -sFORCE_FILESYSTEM=1 "-sEXPORTED_RUNTIME_METHODS=FS,ccall")
set_target_properties(web-pak-fd-check PROPERTIES OUTPUT_NAME wa2-fd-check
    SUFFIX ".mjs" RUNTIME_OUTPUT_DIRECTORY "${fd_check}")
