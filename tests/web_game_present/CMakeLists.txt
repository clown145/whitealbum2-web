add_executable(web-present-check main.cpp
    "${root}/platform/render/surface_host.cpp"
    "${root}/platform/render/frame_layout.cpp"
    "${root}/platform/render/movie_layout.cpp")
target_compile_features(web-present-check PRIVATE cxx_std_20)
target_link_libraries(web-present-check PRIVATE wa2_native_widgets SDL2-static GL)
target_link_options(web-present-check PRIVATE -O1 -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker
    -sPROXY_TO_PTHREAD=1 -sPTHREAD_POOL_SIZE=1 -sEXIT_RUNTIME=1 -sOFFSCREEN_FRAMEBUFFER=1
    -sOFFSCREENCANVAS_SUPPORT=0 -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2)
set_target_properties(web-present-check PROPERTIES SUFFIX ".mjs")
