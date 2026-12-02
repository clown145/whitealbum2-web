# 浏览器构建与验证

下面的命令从仓库根目录执行。公开源码包含浏览器宿主、工具和合成测试。完整的 `wa2-game` 还需要授权的 Main AOT 生成文件和原版资源副本。

## 公开检出可运行的检查

使用 Node.js 运行浏览器组件的合成测试，覆盖 Range 读取、存档和云端协议。公开 CI 使用 Node.js 24，并组装合成站点。

```sh
nice -n 10 node --test --test-concurrency=1 tests/web_*.test.mjs
```

可用合成运行时、资源清单和图像测试启动页的加载流程。该站点没有共享 AOT 模块或真实游戏内容。

```sh
node scripts/stage_web_site.mjs fixture --output build/web-fixture/site
node scripts/serve_web_pak.mjs build/web-fixture/site 8081 --fixture
```

如需单独组装网页文件，可运行 `node scripts/stage_web_site.mjs shell --output build/web-shell/site`。该目标只准备启动页资源。独立 [PAK 查看器](WEB_PAK.md)可在公开检出中编译，使用合成 KCAP/LAC 样例验证 Range 和解包。通过 `git archive` 导出的源码包会省去 SDL 自带的独立测试目录。

## 构建完整游戏

构建需要 Emscripten SDK、CMake 3.20 或更新版本、Ninja、GNU Make、Python 3.12 或更新版本和 Node.js。宿主开发使用 Emscripten 6.0.5。准备 FFmpeg 源码需要 Python 的 `cryptography` 包来验证签名。先将同版的授权输入恢复到 `generated/shared-aot/`、`generated/static-data/`、`generated/codepages/`、`generated/graphics-abi/`。配置阶段会列出缺失文件。日常构建直接编译生成树。确需恢复时，参考[已授权的静态重建流程](WEB_AOT_RECOVERY.md)。

```sh
python3 -m venv build/web-python
. build/web-python/bin/activate
python -m pip install cryptography
export EMCC_CORES=1 BINARYEN_CORES=1 CMAKE_BUILD_PARALLEL_LEVEL=1
nice -n 10 python3 scripts/build_web_media.py
nice -n 10 emcmake cmake -S hosts/web-game -B build/web-game -G Ninja -DCMAKE_BUILD_TYPE=Release
nice -n 10 cmake --build build/web-game --target wa2-game --parallel 1
```

输出为 `build/web-game/site/`，其中 `wa2-game.mjs` 加载 `wa2-game.wasm`。WASM 包含共享游戏函数和初始数据，应按授权管理。接下来用自己的资源副本[在本机运行](WEB_GAME.md#本机运行)。需要部署时，使用[干净的部署目录](WEB_DEPLOY.md#准备站点)。

如果旧分支已在 `build/web-game/site/` 生成标题图或开场包，首次切换到浏览器 fork 时可选用新的 `-B` 构建目录。这样可以保留原构建，也能在独立的 `site/` 下验证默认资源路径。

### 辅助验证

配置时增加 `-DWA2_WEB_BUILD_CHECKS=ON`，可单独构建 `game-saves-check` 和 `web-present-check`。前者检查合成存档和设置重启，后者用合成图案检查 SDL/WebGL 的呈现边界。

```sh
nice -n 10 cmake --build build/web-game --target game-saves-check web-present-check --parallel 1
```

浏览器探针需本地安装 `playwright-core` 和对应浏览器，见 [PAK 查看器的测试环境](WEB_PAK.md#复现组件验收)。运行 `node tests/web_game_saves/browser.mjs`、`node tests/web_game_present/browser.mjs build/web-game/present-check` 和 `node tests/web_game_layout.mjs` 可验证存档、呈现和窗口布局。获得许可后，可在本机已启动的服务上用 `node tests/web_game_startup.mjs http://127.0.0.1:8081/` 采集启动日志、网络请求和帧计数。按 [AGENTS.md](../AGENTS.md) 的范围执行，使用独立浏览器配置，避免操作或查看游戏画面。组件结果和启动帧数只覆盖所测路径。重放私有开场记录时，用 `WA2_STARTUP_SITE` 指向同版部署目录、`WA2_AUDIO_ROOT` 指向资源副本，并用 `WA2_STARTUP_TRACE` 和 `WA2_STARTUP_LOOP_TRACE` 指向两份本地记录，再执行 `nice -n 10 node --test --test-concurrency=1 tests/web_startup_bundles.test.mjs`。

### 修改样式和版本

Tailwind CSS v4 只在维护样式时运行。修改 `hosts/web-game/styles/` 后，从该目录执行 `npm ci` 和 `npm run build:css`，提交生成的 `game.css`。日常构建直接使用仓库中的 CSS。浏览器版本由 `config/web-release.json` 管理。
