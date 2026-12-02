# 浏览器架构

`wa2-game` 从 `hosts/web-game/main.cpp` 进入 `hosts/shared/startup.cpp` 的 `wa2::host::run`。[共同 AOT 目标](../recompiled/CMakeLists.txt)将经授权准备的 Main 生成函数、初始数据和手写运行时编译成 WASM。Windows、Android 与浏览器 AOT 宿主共享游戏代码和原版存档语义。独立原生迁移保留为实验，见[上游架构记录](ARCHITECTURE.md)。

| 位置 | 职责 |
| --- | --- |
| `hosts/web-game/` | 启动页、资源清单、舞台与会话、网页存档面板、Web 构建入口。 |
| `platform/web/` | WasmFS 资源与存储适配、Range 和缓存、触摸与浏览器控件、AudioWorklet。 |
| `hosts/shared/`、`recompiled/`、`engine/`、`game/`、`platform/compat/` | 共用启动、AOT 运行时和实际由宿主引用的游戏、媒体、窗口与资源代码。 |
| `hosts/web-worker/` | 可选的 Cloudflare 静态站点发布、资源 Range 代理和云存档 API。 |
| `tools/web-pak/` | 独立 PAK 查看器和自己的 Worker/文件桥。与游戏复用底层归档和 Range 读取器。 |

[`game.mjs`](../hosts/web-game/game.mjs) 管理启动页、资源清单和语言选择。[`game-session.mjs`](../hosts/web-game/game-session.mjs) 管理 WASM 会话、音频和存档锁的生命周期。[`stage-controls.mjs`](../hosts/web-game/stage-controls.mjs) 管理舞台、工具栏和窗口菜单交互。

游戏和 SDL 窗口逻辑在 Emscripten pthread 中运行。网页主线程持有 WebGL 2 上下文，按应用线程的交换请求呈现。混音线程通过共享环形缓冲向 AudioWorklet 提供音频。网页负责浏览器输入、全屏、窗口适配和音频设备状态。

WasmFS 将清单挂载为只读 `/wa2`，共享代码按普通文件偏移读取。KCAP 和 LAC 的目录解析与成员解压继续走共用代码。浏览器验证 HTTP 206、对象长度、强 ETag 和区间正文后才交给运行时。可用时持久缓存用 OPFS，开场预载用 Cache Storage，两者可按具体资源版本失效。[资源清单协议](WEB_RESOURCE_MANIFEST.md)

可写 `/saves/wa2-main` 通过 WasmFS OPFS 后端与[共用存档适配](../platform/compat/save_files.hpp)挂载。浏览器负责本地存档的文件交换、视图与跨标签页锁。可选的云服务接收经校验的本篇存档，账号、会话及版本索引保存在 D1，存档内容保存在私有 R2。

发布站点由[构建说明](WEB_BUILD.md)里的目标生成。源代码、授权 AOT 构建和携带派生游戏素材的产物分别管理，细节见[部署说明](WEB_DEPLOY.md)。
