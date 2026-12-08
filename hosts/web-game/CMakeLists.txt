cmake_minimum_required(VERSION 3.20)
project(WA2BrowserGame LANGUAGES C CXX)
if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure the browser game with emcmake cmake -S hosts/web-game -B build/web-game")
endif()
get_filename_component(root "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
find_program(WA2_NODE NAMES node REQUIRED)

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

add_compile_options(-pthread -msimd128 "$<$<COMPILE_LANGUAGE:CXX>:-fwasm-exceptions>")
add_link_options(-pthread -msimd128 -fwasm-exceptions)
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
set(WA2_COMPONENT_CHECKS OFF)
add_subdirectory("${root}/recompiled" shared-aot EXCLUDE_FROM_ALL)

set(site "${CMAKE_CURRENT_BINARY_DIR}/site")
set(stage_web_site "${root}/scripts/stage_web_site.mjs")
add_custom_target(wa2-web-shell
    COMMAND "${WA2_NODE}" "${stage_web_site}" shell --output "${site}"
    VERBATIM)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${root}/config/web-release.json")
file(READ "${root}/config/web-release.json" release)
string(JSON version GET "${release}" name)

# The browser enters exactly the same Main program entry and function table.
add_executable(wa2-game main.cpp "${root}/hosts/shared/startup.cpp"
    "${root}/platform/web/game-files.cpp" "${root}/platform/web/story-position.cpp")
target_compile_features(wa2-game PRIVATE cxx_std_20)
target_compile_definitions(wa2-game PRIVATE "WA2_HOST_VERSION=\"${version}\"")
target_include_directories(wa2-game PRIVATE "${EMSCRIPTEN_ROOT_PATH}/system/lib/wasmfs")
set_source_files_properties("${root}/platform/web/game-files.cpp" PROPERTIES COMPILE_OPTIONS "-fno-rtti")
target_link_libraries(wa2-game PRIVATE wa2_function_process SDL2-static GL)
target_link_options(wa2-game PRIVATE
    "$<$<CONFIG:Release>:-O2>"
    "$<$<CONFIG:MinSizeRel>:-Oz>"
    "$<$<CONFIG:RelWithDebInfo>:-O2>"
    --extern-post-js "${CMAKE_CURRENT_SOURCE_DIR}/runtime-meta.mjs"
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker
    -sWASMFS=1 -sPROXY_TO_PTHREAD=1 -sPTHREAD_POOL_SIZE=5 -sEXIT_RUNTIME=1
    -sOFFSCREEN_FRAMEBUFFER=1 -sOFFSCREENCANVAS_SUPPORT=0
    -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2 -sGL_ENABLE_GET_PROC_ADDRESS=1
    -sINITIAL_MEMORY=134217728 -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=2097152)
set_property(TARGET wa2-game APPEND PROPERTY LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/runtime-meta.mjs")
set_target_properties(wa2-game PROPERTIES SUFFIX ".mjs" RUNTIME_OUTPUT_DIRECTORY "${site}")
add_dependencies(wa2-game wa2-web-shell)

# Stage a clean deployment with explicit site and resource options.
set(WA2_WEB_SITE_CONFIG "" CACHE FILEPATH "Optional deployment site-config.mjs")
set(WA2_WEB_TITLE_RESOURCES "" CACHE PATH "Authorized PAK directory for launcher title artwork")
set(WA2_WEB_STARTUP_RESOURCES "" CACHE PATH "Verified PAK directory for an explicit startup profile")
set(WA2_WEB_STARTUP_PROFILE "" CACHE FILEPATH "Optional range profile for the startup bundles")
set(deploy_options)
if(WA2_WEB_SITE_CONFIG)
    list(APPEND deploy_options --site-config "${WA2_WEB_SITE_CONFIG}")
endif()
if(WA2_WEB_TITLE_RESOURCES)
    list(APPEND deploy_options --title-resources "${WA2_WEB_TITLE_RESOURCES}")
endif()
if(WA2_WEB_STARTUP_RESOURCES)
    list(APPEND deploy_options --startup-resources "${WA2_WEB_STARTUP_RESOURCES}")
endif()
if(WA2_WEB_STARTUP_PROFILE)
    list(APPEND deploy_options --startup-profile "${WA2_WEB_STARTUP_PROFILE}")
endif()
add_custom_target(wa2-web-deploy
    COMMAND "${WA2_NODE}" "${stage_web_site}" deploy --wasm-dir "${site}"
        --output "${CMAKE_CURRENT_BINARY_DIR}/deploy" ${deploy_options}
    WORKING_DIRECTORY "${root}"
    DEPENDS wa2-game
    VERBATIM)
add_custom_target(wa2-web-release DEPENDS wa2-web-deploy)

option(WA2_WEB_BUILD_CHECKS "Configure the browser save and presentation component checks" OFF)
if(WA2_WEB_BUILD_CHECKS)
    add_subdirectory("${root}/tests/web_game_saves" save-check EXCLUDE_FROM_ALL)
    add_subdirectory("${root}/tests/web_game_present" present-check EXCLUDE_FROM_ALL)
endif()
