cmake_minimum_required(VERSION 3.20)
project(WA2BrowserGame LANGUAGES C CXX)
if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure the browser game with emcmake cmake -S hosts/web-game -B build/web-game")
endif()
get_filename_component(root "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)

# Never generate code from a game executable during a host build. Report the
# absent prepared inputs together, before trying a third-party configuration.
set(missing)
foreach(input IN ITEMS
    generated/shared-aot/sources.cmake
    generated/shared-aot/native/provenance.json
    generated/shared-aot/native-language/provenance.json
    generated/shared-aot/native-progress/provenance.json
    generated/shared-aot/native-text/provenance.json
    generated/shared-aot/weather_batch.inc
    generated/shared-aot/sprite_geometry.inc
    generated/shared-aot/snow_motion.inc
    generated/shared-aot/vertex_grid.inc
    generated/static-data/image.cpp
    generated/static-data/static_data.hpp
    generated/codepages/nls_snapshot.hpp
    generated/codepages/tables.cpp
    generated/graphics-abi/source_abi.hpp)
    if(NOT EXISTS "${root}/${input}")
        list(APPEND missing "${input}")
    endif()
endforeach()
if(missing)
    list(JOIN missing "\n  " details)
    message(FATAL_ERROR "Missing prepared shared AOT game inputs:\n  ${details}\nRestore the same authorized generated source and data trees used by the released hosts, then reconfigure.")
endif()

add_compile_options(-pthread "$<$<COMPILE_LANGUAGE:CXX>:-fexceptions>")
add_link_options(-pthread -fexceptions)
set(SDL_STATIC ON CACHE BOOL "" FORCE)
set(SDL_SHARED OFF CACHE BOOL "" FORCE)
set(SDL_AUDIO OFF CACHE BOOL "" FORCE)
set(SDL_TEST OFF CACHE BOOL "" FORCE)
set(SDL_TESTS OFF CACHE BOOL "" FORCE)
add_subdirectory("${root}/tools/SDL-release-2.32.10" sdl EXCLUDE_FROM_ALL)
set(sdl "${root}/tools/SDL-release-2.32.10")
set_property(SOURCE
    "${sdl}/src/video/emscripten/SDL_emscriptenvideo.c"
    "${sdl}/src/video/emscripten/SDL_emscriptenevents.c"
    "${sdl}/src/video/emscripten/SDL_emscriptenopengles.c"
    DIRECTORY "${sdl}" APPEND PROPERTY COMPILE_DEFINITIONS WA2_BROWSER_WEBGL=1)
set(WA2_SHARED_AOT_CHECKS OFF CACHE BOOL "" FORCE)
set(WA2_AOT_DIAGNOSTICS OFF CACHE BOOL "" FORCE)
add_subdirectory("${root}/recompiled" shared-aot EXCLUDE_FROM_ALL)

set(site "${CMAKE_CURRENT_BINARY_DIR}/site")
file(MAKE_DIRECTORY "${site}")
configure_file("${root}/hosts/web-worker/_headers" "${site}/_headers" COPYONLY)
set(app_assets manifest.webmanifest app-icon.svg app-icon-192.png app-icon-512.png apple-touch-icon.png)
set(asset_rules "${root}/hosts/web-worker/.assetsignore")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${asset_rules}")
file(READ "${asset_rules}" site_rules)
foreach(asset IN LISTS app_assets)
    string(APPEND site_rules "\n!${asset}")
endforeach()
file(CONFIGURE OUTPUT "${site}/.assetsignore" CONTENT "${site_rules}\n" @ONLY)
foreach(asset IN ITEMS game.mjs game.css launcher-text.mjs language-picker.mjs save-manager.mjs cloud-save-client.mjs cloud-save-ui.mjs cloud-save-text.mjs cloud-save-auto.mjs cloud-save-queue.mjs winter-studio.webp
        ${app_assets})
    configure_file("${CMAKE_CURRENT_SOURCE_DIR}/${asset}" "${site}/${asset}" COPYONLY)
endforeach()
foreach(asset IN ITEMS save-transfer.mjs save-zip.mjs save-lock.mjs cloud-save-merge.mjs game-language.mjs widget-labels.mjs remote-pak.mjs startup-bundles.mjs bgm-read-ahead.mjs kcap-read-ahead.mjs opfs-cache.mjs story-prediction.mjs prefetch-assets.mjs story-prefetch.mjs browser-widgets.mjs game-viewport.mjs window-menu.mjs audio-device.mjs audio-processor.mjs)
    configure_file("${root}/platform/web/${asset}" "${site}/${asset}" COPYONLY)
endforeach()
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${root}/config/release.json")
file(READ "${root}/config/release.json" release)
string(JSON version GET "${release}" name)
configure_file("${CMAKE_CURRENT_SOURCE_DIR}/index.html" "${site}/index.html" @ONLY)

# The browser enters exactly the same Main program entry and function table.
add_executable(wa2-game main.cpp "${root}/hosts/shared/startup.cpp"
    "${root}/platform/web/game-files.cpp" "${root}/platform/web/story-position.cpp")
target_compile_features(wa2-game PRIVATE cxx_std_20)
target_compile_definitions(wa2-game PRIVATE "WA2_HOST_VERSION=\"${version}\"")
target_include_directories(wa2-game PRIVATE "${EMSCRIPTEN_ROOT_PATH}/system/lib/wasmfs")
set_source_files_properties("${root}/platform/web/game-files.cpp" PROPERTIES COMPILE_OPTIONS "-fno-rtti")
target_link_libraries(wa2-game PRIVATE wa2_function_process SDL2-static GL)
target_link_options(wa2-game PRIVATE
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker
    -sWASMFS=1 -sPROXY_TO_PTHREAD=1 -sPTHREAD_POOL_SIZE=4 -sEXIT_RUNTIME=1
    -sOFFSCREEN_FRAMEBUFFER=1 -sOFFSCREENCANVAS_SUPPORT=0
    -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2 -sGL_ENABLE_GET_PROC_ADDRESS=1
    -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=2097152)
set_target_properties(wa2-game PROPERTIES SUFFIX ".mjs" RUNTIME_OUTPUT_DIRECTORY "${site}")

# A published site includes the immutable opening packs. Keep the regular
# game target buildable on machines that only have the prepared AOT sources.
set(WA2_WEB_STARTUP_RESOURCES "${root}/build/web-local-paks" CACHE PATH "Verified game resource copy for the web release")
add_custom_target(wa2-web-release
    COMMAND python3 "${root}/scripts/build_web_title_art.py"
        --resources "${WA2_WEB_STARTUP_RESOURCES}" --output "${site}"
    COMMAND python3 "${root}/scripts/build_web_startup.py"
        --resources "${WA2_WEB_STARTUP_RESOURCES}" --output "${site}/startup"
    DEPENDS wa2-game
    VERBATIM)

add_subdirectory("${root}/tests/web_game_saves" save-check EXCLUDE_FROM_ALL)
add_subdirectory("${root}/tests/web_game_present" present-check EXCLUDE_FROM_ALL)
