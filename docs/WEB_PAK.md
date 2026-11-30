# 在浏览器中按需读取 PAK

这个查看器把项目已有的 KCAP/LAC 解析和 LZSS 解压代码编译成 WebAssembly。打开含 KCAP/LAC 目录的 PAK 时，浏览器先读取文件头和成员目录。点选成员后才读取它的存储区间，显示解压后的字节数和 SHA-256。整个过程可以使用自己电脑上的 PAK 副本，第一步无需云存储或账号。

## 用本地副本启动

准备好 Emscripten SDK 环境，使 `emcmake` 和 `em++` 在命令行中可用。还需要 CMake 3.20 或更新版本、Ninja 和 Node.js。把要验证的 **PAK 副本**放入项目下的 `build/web-local-paks/`。本地服务会收录该目录及其直接 `IC/` 子目录里的普通 `.pak` 文件，保留对应的逻辑路径。该目录独立于网页构建产物。仓库提供查看器和合成样例生成代码，真实游戏素材由使用者自行准备。

从仓库根目录执行，以下 macOS/Linux 命令以较低优先级串行构建。

```sh
EMCC_CORES=1 BINARYEN_CORES=1 nice -n 10 emcmake cmake -S hosts/web -B build/web-pak -G Ninja -DCMAKE_BUILD_TYPE=Release
EMCC_CORES=1 BINARYEN_CORES=1 nice -n 10 cmake --build build/web-pak --parallel 1
node scripts/serve_web_pak.mjs build/web-pak/site 8080 build/web-local-paks
```

1. 等终端输出查看器地址，在本机打开 [本地 PAK 查看器](http://127.0.0.1:8080/?manifest=/local/manifest.json)。服务启动时会在本机顺序读取所选 PAK，计算整包和分块摘要。较大的副本会增加这一步的等待时间。
2. 页面会加载 `/local/manifest.json` 和默认包的目录。带副本目录参数启动时，访问站点首页也会自动选择本地清单。浏览器通过 HTTP Range 取用所需字节。
3. 在“资源包”选择要查看的包，点“打开资源包”。在成员一行点“读取”即可查看结果。名称中的非 ASCII 原始字节以 `\xNN` 显示，读取使用成员在包内的序号。

只想试用时，可省略服务命令的最后一个目录参数，使用 `/demo/manifest.json`。服务会在内存中生成 KCAP、LAC 和带媒体签名的随机读取样例。两种模式都在 `127.0.0.1` 上提供服务。PAK 副本留在指定目录，不需要打入 WASM 或复制到 `build/web-pak/site/`。

## 字节如何到达解包器

| 层 | 实现 | 作用 |
| --- | --- | --- |
| 网页与 WASM Worker | `hosts/web/` | 接收清单地址和成员选择，调用 C++ 读取器，显示结果 |
| 文件描述符与归档 | `platform/resource_fd.cpp`、`engine/resource_archive.cpp` | 按原 PAK 偏移读取，在客户端解析 KCAP/LAC 并解压所选成员 |
| 浏览器只读文件系统 | `platform/web/remote-fs.mjs`、`pak-bridge.mjs` | 将清单挂载在 `/wa2`，为 C/C++ 提供同步的文件读取与定位 |
| 网络与缓存 | `platform/web/pak-io-worker.mjs`、`remote-pak.mjs`、`opfs-cache.mjs` | 独立 Worker 读取缺失区间，把校验过的字节送回请求方 |

缓存未命中时，等待的是运行 WASM 的 Worker，页面仍可处理浏览器事件。网络按需传输原包的字节区间，已有压缩成员以整个成员为解压单位。对直接封装媒体的 PAK，可选择文件头或文件尾的 64 KiB 计算 SHA-256。Worker 消息 `{ op: "readRange", offset, length }` 也支持文件内自选区间，单次上限 256 KiB，返回起始偏移、字节数和摘要。该结果只验证所选区间，媒体解码与影片播放仍待接入。

内存缓存默认上限 16 MiB，重叠和重复读取会复用已有或正在请求的区间。可用时，查看器还使用站点私有文件系统 OPFS，默认上限 128 MiB、1,024 个区间。缓存按对象 URL、强 ETag 和总长区分版本。读磁盘缓存时按覆盖的 16 KiB 数据页校验 SHA-256，发现损坏会删除记录并重新取数。浏览器清理站点存储、配额不足或缺少相应能力时，可继续从源站读取。

页面同时显示本次加载清单以来的有效 PAK 下载量（`networkBytes`）和成功请求数（`networkRequests`）。每个通过状态、范围、总长、ETag、内容编码及实际长度校验的 HTTP 206 响应记一次，字节数取该响应的正文长度。多个读取共用同一个请求时也只记一次。WASM 与网页下载、清单、内存或 OPFS 缓存命中、请求头以及失败尝试均不计入。失败后重试成功只计成功的那次。重新加载清单会从零开始，同一清单下切换资源包会继续累加。

## 接入其他 HTTP 服务器

静态部署可在首页填写清单 URL，或使用 `/?manifest=清单地址` 作为入口。本地副本模式会自动生成清单。以后更换存储服务时，沿用下面的版本 1 格式即可。以下大小和 ETag 是格式示例，实际值取自源站正在提供的同一版本对象。

```json
{
  "version": 1,
  "files": [
    {
      "path": "IC/example.pak",
      "url": "./archives/example.pak",
      "size": 2097152,
      "etag": "\"example-v1\""
    }
  ]
}
```

- `path` 是挂载目录下的相对文件名。保留子目录，路径使用 `/`。拒绝绝对路径、重复路径和 `..`。
- `url` 可以是 HTTP(S) 对象地址，也可以是相对于**清单最终地址**的 URL。`size` 是完整 PAK 的字节数。`etag` 是对象的强 ETag，值包含双引号，并须与响应一致。
- 线上静态站点通过 HTTPS 提供 `build/web-pak/site/` 的内容，本机开发可用回环 HTTP。给页面和 Worker 脚本返回 `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`，使同步读取桥可用。以 `application/wasm` 提供 WASM。
- 源站接受单区间 `Range: bytes=start-end`，返回 `206 Partial Content` 和准确的 `Content-Range`、`ETag`、响应字节数。按原包偏移寻址的 PAK 对象关闭传输压缩和自动内容转换。
- 清单或 PAK 跨域时，在对应源站允许查看器页面的 Origin 读取。PAK 的 CORS 配置允许 `GET` 和 `Range`，并暴露 `Content-Range, ETag, Content-Encoding`。组件可直接使用本地服务。R2 等对象存储的上线部署可在验证实际包之后再做。

若页面提示跨源隔离失败，先检查访问地址和 COOP/COEP 响应头。若 Range 请求返回整个文件的 `200`，组件取消响应，避免整包下载。ETag、区间、总长或内容编码不符也会报错。更新对象时应同时发布匹配的新清单，再加载新清单。本地副本改动后，重启本地服务以重新建立清单。网络中断和临时服务端错误会在有限重试后反馈给页面。

## 和完整浏览器移植的关系

当前可构建的 Web 目标是 `pak-module`，覆盖浏览器上的文件描述符读取、目录解析与成员解压。本体游戏的共享入口是 `wa2::host::run(Startup)`，对应 `hosts/shared/startup.cpp`。完整 Web 宿主还需经 `Startup.mount_resources` 挂接 `/wa2`、接入窗口与呈现、输入、音频和可写存档，并链接与现有宿主相同的静态生成函数和初始化镜像。构建输入包括 `generated/shared-aot/sources.cmake` 及其 C++ 源文件、`generated/static-data/image.cpp` 等私有产物。公开仓库提供的查看器可以独立构建，整部游戏的 Web AOT 链接目标和可玩性验证仍待完成。[共享启动入口](../hosts/shared/startup.cpp) · [AOT 构建配置](../recompiled/CMakeLists.txt) · [移植约定](../config/porting_contract.json)

## 复现组件验收

从仓库根目录运行。网络层和本地源站的测试使用 Node.js 内置测试工具。浏览器测试使用无界面 Chromium 和合成字节，检查实际 HTTP 区间、重复读取、刷新后 OPFS 命中、媒体首尾随机读取和 C++ 文件描述符语义。测试依赖和产物均留在忽略的 `build/` 内。

```sh
nice -n 10 node --test --test-concurrency=1 tests/web_*.test.mjs
npm install --no-save --prefix build/web-test-deps playwright-core
build/web-test-deps/node_modules/.bin/playwright-core install chromium --only-shell
EMCC_CORES=1 BINARYEN_CORES=1 nice -n 10 cmake --build build/web-pak --parallel 1 --target pak-module web-pak-fd-check
nice -n 10 node tests/web_pak_browser.mjs build/web-pak/site
```

已有 Chromium 时可跳过浏览器安装，通过 `CHROME_BIN` 指定其可执行文件。要和本机 C++ 读取副本的结果对照，可再运行下面的命令。目录参数之后先列 KCAP/LAC 文件，再用可选的 `--media` 列出要验证首尾字节的直接媒体文件。

```sh
nice -n 10 c++ -std=c++20 -O2 -Iengine -Iplatform -Itools/WindowsRecompTool-main/include \
  tests/web_pak_reference.cpp engine/resource_archive.cpp platform/file_io.cpp -o build/web-pak-reference
nice -n 10 node tests/web_pak_browser.mjs build/web-pak/site build/web-local-paks \
  fon.pak IC/script.pak --media mv000.pak
```
