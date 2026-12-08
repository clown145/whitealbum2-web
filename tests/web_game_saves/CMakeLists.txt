add_executable(game-saves-check main.cpp "${root}/platform/web/game-files.cpp"
    "${root}/platform/web/story-position.cpp")
target_compile_features(game-saves-check PRIVATE cxx_std_20)
target_include_directories(game-saves-check PRIVATE "${EMSCRIPTEN_ROOT_PATH}/system/lib/wasmfs")
set_source_files_properties("${root}/platform/web/game-files.cpp" PROPERTIES COMPILE_OPTIONS "-fno-rtti")
target_link_libraries(game-saves-check PRIVATE wa2_function_process SDL2-static GL)
target_link_options(game-saves-check PRIVATE -O1 -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker
    -sWASMFS=1 -sPROXY_TO_PTHREAD=1 -sPTHREAD_POOL_SIZE=4 -sEXIT_RUNTIME=1
    -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=2097152)
set_target_properties(game-saves-check PROPERTIES SUFFIX ".mjs")
