# 本篇共享 AOT 浏览器宿主

本篇的浏览器目标是 `wa2-game`。玩家点击“开始游戏”后，页面加载 WebAssembly。应用线程调用 Windows、Android 共用的 `wa2::host::run`，执行同一批生成的 C++ 函数和初始数据。网页主线程持有 SDL 画布与 WebGL 2 上下文，按应用线程的交换请求提交画面。Web 平台还负责窗口、输入、音频设备、资源访问与存档。Special Contents 使用独立程序入口，此目标目前接入本篇。[浏览器入口](../hosts/web-game/main.cpp) · [共享启动入口](../hosts/shared/startup.cpp)

## 在本机使用

准备已构建的 `build/web-game/site/` 和本篇资源副本。保留根目录与 `IC/` 下的 PAK。汉化版的 `grp/*.tga` 或 `IC/grp/*.tga` 散装图片也可放在副本的对应路径，所选语言须有配套脚本和字体。以下命令使用 `build/web-local-paks/`，仅监听本机回环地址。

```sh
node scripts/serve_web_pak.mjs build/web-game/site 8081 build/web-local-paks --game
```

首页先读取资源清单，语言列表随本次挂载的文件生成。浏览器界面有简体中文、日语、英语和乌克兰语四套文案。本文使用的资源清单提供简体中文和日语。中日脚本包各有 187 对场景文件，两套字体包各有四张必需字图。共享引擎也支持英语和乌克兰语补丁。选择语言后，启动按钮和提示立即切换。点击“开始游戏”时，共享引擎使用所选剧本和字体。浏览器也会翻译原程序两个窗口菜单和七个对话框中已识别的固定标签。

本份汉化补丁中的 35 张标题和系统散图与包内图片同名。浏览器在中文模式保留它们，在其他语言模式下按路径、长度和内容标识剔除已知汉化覆盖。日语模式回到原版图包，31 张来自根目录的 `grp.pak`，另 4 张来自 `IC/grp.pak`。例如标题图 `T0100.tga` 的汉化按钮为「开始游戏」，包内原图为「はじめから」。设置图 `sys_03100.tga` 的「文本显示速度」对应「テキスト表示速度」。其他版本的同名散图仍按其原有优先级加载。

用独立的 Chromium 会话分别自动启动中文和日语，两次都记录到第 1,800 帧。中文读取了散装标题按钮和 `fon.pak`，日语从 `grp.pak` 读取相应标题图并使用 `fnt.pak`；日语启动期间没有读取汉化散图。检查仅使用资源请求和帧计数，未操作游戏内菜单。

首页以冬季街景铺满视口，在右上角提供存档管理，底部控制坞集中显示版本、存储提示、语言和启动按钮。安装 WebP 工具（`cwebp`）后，可以从本地资源副本为站点生成街景和透明标题标志，也可使用下方的 `wa2-web-release` 一起构建。生成的图像保存在被 Git 忽略的目录。缺少这些文件时，首页使用随站点交付的 `winter-studio.webp`、冬夜渐变和衬线文字标题。

```sh
python3 scripts/build_web_title_art.py --resources build/web-local-paks --output build/web-game/site
```

打开服务打印的首页，选择语言后点“开始游戏”。服务器启动时会顺序校验本地副本。要在本地使用与正式站相同的开场预载，可先构建下方部署步骤中的 `wa2-web-release` 目标。游戏舞台的工具栏默认隐藏。鼠标移到网页顶部 20 像素内、按 Tab，或在触屏上轻点顶边和从顶边下划，都可呼出居中的工具栏。桌面端展开的子菜单可在鼠标移动到浮层时保持打开。按 Esc、轻点菜单外侧或执行菜单命令可收起。[资源及语言配置](LANGUAGE_RESOURCES.md)

浏览器需提供安全上下文、跨源隔离、WebAssembly 线程、WebGL 2、Web Audio 和 OPFS。本机可使用 `http://127.0.0.1`，远端站点使用 HTTPS。存档写入该站点自己的浏览器存储。更换源站地址或端口会进入另一个存储空间，清除站点数据会删除存档。预期的客体存档路径和各章节的目录划分由共用存档层保留。

Android 系统 WebView 默认不开放 `SharedArrayBuffer` 等需要跨源隔离的接口。选用系统内核的浏览器或应用内浏览器可能在 HTTPS 站点上也无法启动游戏。遇到跨源隔离或共享内存提示时，可复制网址到独立 Chrome 的普通标签页打开。自行部署时也请检查页面的 COOP/COEP 响应头。[Android WebView 接口文档](https://developer.android.com/reference/androidx/webkit/Profile#setCrossOriginIsolatedAllowlist(java.util.Set%3Cjava.lang.String%3E))

游戏默认以 1280×720 内部窗口模式启动。Win32 屏幕尺寸和 Direct3D 显示模式共用 SDL 的 1280×720 虚拟桌面，开场影片和游戏画面按 16:9 铺满浏览器安全区内能容纳的最大区域。横屏安全区比 16:9 更宽时，等比画面在安全区内左右居中。手机转屏后会重新计算画面和触摸坐标。单指轻点或拖动对应左键，双指轻点在两指中间触发右键，顶部“游戏右键”按钮作用在最近的触摸位置。舞台、工具栏和游戏对话框统一采用深色主题。已识别的滑块设置对话框按行排版，滑块右侧显示当前数值。其他控件模板沿用程序提供的坐标，内容过高时可滚动至确认按钮。

复核横屏画面时，可在已配置的构建树中执行 `nice -n 10 cmake --build build/web-game --target web-present-check --parallel 1`，再运行 `node tests/web_game_present/browser.mjs build/web-game/present-check` 和 `node tests/web_game_layout.mjs`。前者用合成图案读取 SDL 交换后的 WebGL 缓冲边缘，后者用合成宿主检查手机转屏、安全区和旧版窗口设置。

从旧窗口设置启动时，原本铺满客户区的开场影片会随适应窗口命令更新呈现范围。WebGL 探针涵盖 1024×576 和 800×450 客户区在播放中切到 1280×720 的情形，也检查了影片指定的局部显示位置。

支持网页全屏的浏览器可通过顶部全屏图标、画面设置、Alt+Enter 或游戏内 OPTIONS 切换。用系统手势或 Esc 退出全屏后，画面回到适应窗口状态，顶部按钮和菜单随之更新。不提供元素全屏的浏览器会隐藏顶部快捷按钮。

选择“返回启动设置”会走游戏的正常关闭流程。确认退出后网页回到启动页。游戏运行期间关闭或刷新页面时，支持离页确认的浏览器会提示是否离开。要保留当前剧情位置，请先在游戏中存档。顶部的“后台自动静音”默认关闭，开启后切到后台会淡出，回到前台会淡入。该选项保存在本站浏览器设置中。音频上下文被系统挂起时，网页在回到前台和玩家再次操作画布时尝试恢复。前台舞台会在浏览器支持且允许的情况下申请屏幕常亮锁，切到后台或结束游戏时释放。

### 存档和设置

在游戏中正常保存后，使用同一浏览器配置和同一站点重新打开，即可通过游戏的“读取”继续。正式游玩宜使用普通窗口；无痕窗口关闭后浏览器会清除该会话的数据。本地资源服务器可重启，保持使用原来的地址和端口即可。

| 内容 | 本篇在浏览器 OPFS 中的位置 |
| --- | --- |
| 手动槽位、快速存档、全局章节及影片解锁 | `wa2-main/Documents/Leaf/WHITE ALBUM2/` 下的 `save_NN.sav`、`save_Q.sav`、`Sys.sav` |
| 游戏音量、显示等设置 | `wa2-main/` 下的 `system.ini`、`d3d.ini` |

首页和存档面板跟随系统的浅色或深色设置。落雪只在启动页显示，进入舞台时停止。启用系统“减少动态效果”会关闭飘雪和入场位移。

首次打开时，启动器按浏览器报告的首选语言顺序（`navigator.languages`、`navigator.language`）与当前资源清单匹配。日语浏览器优先使用日语，繁体中文偏好匹配当前提供的简体中文包。没有任何匹配时优先选择简体中文，再回退到清单中的首个可用选项。手动选择会保存在本站，之后优先使用。复核槽位和游戏配置时，可以在已配置的构建树中执行 `cmake --build build/web-game --target game-saves-check --parallel 1`，再执行 `node tests/web_game_saves/browser.mjs`。测试默认使用 Chromium，也可用 `WEBKIT=1 node tests/web_game_saves/browser.mjs` 检查 WebKit。它使用独立的合成场景和临时持久化配置，写入手动第 17 槽和快存，关闭浏览器后重开并覆盖手动槽，再次重启读取两槽。通过原游戏的 AOT 存取入口核对了缩略图、场景状态、脚本变量，通过游戏使用的配置接口核对了音乐音量、音效音量和显示宽度。

### 和 PC 互传存档

在首页右上角打开 **存档管理**。所有文件操作均在当前浏览器进行。升级前已打开的旧版游戏标签页请先正常退出，再开始导入或导出。

- **从 PC 导入**。打开 Windows 文档中的 `Leaf/WHITE ALBUM2/`，通过“选择文件”或拖放导入一个或多个 `save_00.sav` 至 `save_99.sav`、`save_Q.sav` 或 `Sys.sav`。单独导入的文件进入本篇目录。确认清单中每个槽位均标为“新增”或“覆盖”，确认后才会写入。
- **保留章节目录**。如需保留独立的初始篇或终章存档，请将 `WHITE ALBUM2 -introductory chapter-` 或 `WHITE ALBUM2 -closing chapter-` 文件夹连同目录名打包为 ZIP 后导入。支持普通的未加密 ZIP，内含原样存储或 Deflate 压缩的存档。
- **导出到 PC**。点击 **下载 ZIP**，备份包含本站已有的手动槽、快存与系统进度。关闭 PC 游戏后，把压缩包中 `Documents/Leaf/` 下对应的文件夹复制到 Windows 的“文档/Leaf/”中。同名文件会替换 PC 上的旧进度，可先保留旧文件的副本。

浏览器保留存档原始字节，导入时检查文件结构和目标目录。校验范围是 WHITE ALBUM2 本篇。同名 `Sys.sav` 没有版本签名，请只选本篇文件。续读某个剧情点还需要与写档时相容的剧本资源。导入期间如果页面中断，下次启动或打开存档管理时会恢复未完成的写入。

在 Chromium 和 WebKit 的临时存储中，已把 10 个 PC 手动槽和 1 个系统档导入、导出，再与原文件逐字节核对。重新打开浏览器后，共享 AOT 的存档预览入口读出了全部 10 个槽的原始头和缩略图。另用合成的剧情数据验证了手动槽和快存经备份还原后能恢复脚本位置与变量；实际 PC 槽的后续剧情和 Windows 实机的反向续玩未逐项验证。

### 网页云存档

云服务配置完成后，在启动页的「存档管理」中首次选择 GitHub 验证。返回网页后，确认登录名并设置至少 15 个字符的密码。登录名预填 GitHub 用户名，可以修改。之后可以直接用站内登录名和密码登录，忘记密码时由绑定的 GitHub 账号验证。每个浏览器的本地存档仍保存在本站 OPFS 中。

- 外部 `.sav` 或 ZIP 先经上方的导入入口写入网页存档库。云端只接收独立通过服务端校验的本篇手动档、快存和系统档。`Sys.sav` 格式没有签名，按已知完整写入长度检查。
- 点击「立即同步」比较本浏览器的基准版本、当前本地存档和云端版本。不同槽可以合并，同槽冲突逐一选择。首次上传、切换账号后携带本地档、以及会删除云端文件的同步会显示确认清单。若需要保留冲突的两个版本，可在确认前下载本地 ZIP。
- 本地存档归属确认后，自动同步默认开启，可按浏览器和账号关闭。普通档和快存每次成功写入且内容变化，都独立排队并提交一版。`Sys.sav` 从这一轮第一次变更起固定计时 5 分钟，期间只排队最新内容，后续改动不会重置计时。正常退出或点击「立即同步」会提前提交正在等待的系统档。网络中断时保留队列，重开网页或恢复联网后补传。
- 存档可以在游玩时上传。没有本地冲突的云端更新在启动页拉取，游戏运行时保留本地正在使用的文件。不同槽的上传可以自动合并，发生同槽冲突时使用「立即同步」。确认冲突选择前，排队的本地版本先保存在云端历史中，然后更新当前版本。
- 历史中恢复不同内容的旧版本会生成一条新提交。本地有未同步改动时需先同步。每账号共用 16 MiB，按 R2 中不同内容的字节数计入配额，同一内容只占用一次。当前档、可恢复历史和暂存上传均占用配额。可以在历史里清理旧版本，清理保留当前版本。每个账号至多保留 256 条提交。上传中断后的暂存会定期回收。

### 前端样式与主屏幕模式

宿主使用原生 HTML 和 ES Modules，Tailwind CSS v4 仅在维护样式时运行。基础色板、字体和圆角映射为语义化的表面、边框及文字色，再由启动页、舞台和控件样式使用。修改 `hosts/web-game/styles/` 后，在宿主目录重新生成并提交 `game.css`。

```sh
cd hosts/web-game
npm ci
npm run build:css
```

CMake 直接复制已压缩的 `game.css`，正常构建和浏览器测试无需安装 Tailwind。发布的字体栈使用系统字体，图标、CSS、模块和应用清单均由站点同源提供。CMake 将主屏幕所需文件加入构建输出的 Static Assets 发布白名单。

站点提供 `manifest.webmanifest` 和应用图标。可在提供此功能的浏览器菜单中选择添加到主屏幕，再从图标进入独立窗口。这适用于无法调用元素全屏的 iOS Safari。主屏幕模式仍需要可访问的资源源站。上面的本地 PAK 验证服务器只提供游戏和启动所需资源，验证安装入口时需使用能以正确 MIME 类型提供清单和图标的静态站点服务。

## 开场预载

启动页分阶段显示清单、运行环境和开场包准备状态。开场包阶段按实际准备的字节数更新进度条，失败可重试。当前资源版本将开场轨迹用到的字体、标题画面、片头、标题曲，以及封包目录、默认对话框和常用界面音效合并成 3 个包，共 19,232,399 字节。浏览器校验各包的 SHA-256 后再进入游戏。之后游戏按原 PAK 的文件偏移读取，覆盖范围内的内容直接来自启动包，后续剧情仍依脚本和实际读取按需加载。

启动包在当前站点的 Cache Storage 中独立缓存。重新进入可复用已校验的包。某一包下载失败时，启动页允许重试。浏览器可根据剩余空间回收缓存。存档和配置保存在独立的 OPFS 目录。构建器只从本机副本提取指定区间并校验摘要，生成文件位于忽略的构建目录。切换到不同版本或自定义资源时，读取器会检查来源、版本、文件大小和强 ETag，匹配不到的清单使用常规 Range 读取。

可以用 `node tests/web_startup_delivery.mjs <站点> <开场读取记录.json> <资源副本目录>` 复验。测试浏览器运行真实启动页，用合成入口替换游戏模块，检查首访下载进度、重开后的正文请求数，并将每次读取与副本逐字节核对后的摘要比较。

在正式域名使用新的 Chromium 和 WebKit 浏览器配置重放至标题曲循环，共 540 次读取。两者首访均请求 1 个启动索引、3 个启动包，游戏读取触发的额外 PAK 请求为 0。重开后索引和包均从本地取得。普通清单、网页和 WASM 单独计数。之后的剧情仍会下载新素材。使用本地第 1002 场脚本位置复验时，预读用 9 次请求准备了 10 句语音和 4 张立绘，取用这批素材时额外请求为 0。

## 早期本地启动测量

2026-11-30 在 macOS 上用 Chromium 和本篇中文资源副本验证。清单含 49 个 PAK 和 35 个散装图片，共 8,533,403,369 字节。下表记录首次可玩版本 `72eb5e9` 的基线。从进入共享游戏代码开始计时，只计成功读取的资源正文。游戏 WASM 与页面的传输、编译时间单独排除。

| 冷缓存阶段 | 进入游戏代码后 | 累计下载资源 | 累计 HTTP Range 请求 |
| --- | ---: | ---: | ---: |
| 首次提交画面 | 0.71 秒 | 18,754 字节 | 6 |
| 第 120 帧 | 5.20 秒 | 9,640,143 字节 | 81 |
| 第 1,800 帧 | 41.68 秒 | 18,189,687 字节 | 320 |

游戏经过片头，随后读取了标题图片 `grp/T0100.tga`、`grp/T0200.tga` 和背景音乐。320 个资源响应全部返回 HTTP 206。由于复用原游戏的读取逻辑，有些文件会按其用途读完，例如这次启动中完整读了 6,779,747 字节的 `fon.pak`。另一次测试在同一浏览器存储中重新打开页面，首帧和第 120 帧的累计资源网络请求均为零。章节操作、结局和其他浏览器仍需另行验收。

启用影片预读后，同机复测冷缓存首帧用时 0.72 秒，读取 18,754 字节；第 120 帧累计 57 次请求、9,738,447 字节。热缓存至第 120 帧的资源网络请求为零。复核时，先运行上面的本地游戏服务并准备 `playwright-core` 和 Chromium，然后执行 `node tests/web_game_startup.mjs`。可用 `CHROME_BIN` 指定 Chromium 路径。

### 剧情与界面资源预读

共享 AOT 在提交画面时提供当前脚本的实际位置、语音编号状态和皮肤。网页只在已确定的执行路径上向前看最多十句对白。前五句的语音、立绘、背景、音乐、音效和已知转场遮罩按出现顺序优先准备。遇到选项、跳转、脚本调用或未识别的命令时停止推断。换场、回退或读档会更新窗口；游戏实际发出的读取始终有效。

每个剧情窗口最多预取 4 MiB 正文。已定位的立绘、背景和普通音效在剩余预算内按成员读取。超过 1 MiB 的音乐或超过 4 MiB 的音效先准备开头 512 KiB。相邻短语音可以合并为至多 512 KiB 的连续区间，较大的单句可以独立取齐。首次查找某个声音包时读取包头和目录，之后在内存中二分查找。解析使用当前语言、散装图覆盖和根/IC 的实际文件优先级。HTTP 范围、ETag 和 OPFS 完整性检查与前台共用。

标题页按需读取资源。进入剧情后，网页才利用空闲时间准备五个系统提示音和存读档、设置页的固定贴图，取得游戏实际的皮肤编号后再准备对应的对白框。读到新的剧情时先处理剧情。电影播放期间或标签页隐藏时暂缓剧情和菜单预读。普通前台请求接管重叠的下载，紧急小读取或不相干的读取可以中断后台传输。最近实际读取的背景和立绘最多使用原有 16 MiB 内存缓存的一半作为优先保留区，整张图片已经上传后的绘制沿用原有纹理生命周期。持久化下载缓存保持 128 MiB，独立于玩家的槽位和缩略图。

控制台的 `wa2PrefetchStats()` 可查看预测位置、完成的资源数、合并批数、已准备的剧情/界面字节和后台传输。后台网络字节只统计校验完成的分片。前后台合计的 `fetchAttempts` 记录实际发起的 Range，含 `abortedAttempts` 和 `failedAttempts`。CDN 重定向可能在浏览器网络面板中另占一行。`demandBytesFromHints` 是前台从预读区间累计读取的字节，可包括多次读取同一段。对照网络请求数可判断具体场景是否仍需联网。

本地 Chromium 用真实中文初章的脚本快照和资源副本，在 80 毫秒延迟、20 Mbps 下复核了两段剧情。场景 `1002` 的十句语音和四次立绘切换共 2,428,154 字节，按剧情顺序准备后再读取这 14 项，新增资源请求为零。场景 `1001` 的首张背景、转场遮罩和两个音效的预读区间也全部命中。这个检查走实际浏览器读取器，计量的是素材字节。另有共享 AOT 读档测试覆盖跨线程脚本传递、子脚本、回跳、非法偏移和非默认皮肤。正式宿主的标题音乐测试连续采样两段各 16 秒，分别在后台准备了约 7.5 MB 和 6.5 MB 界面素材。第二段在页面主线程插入 7 次 65 毫秒忙等，两段都记录到零新增音频缓冲耗尽帧、零播放时间线缺口和零段有声之间的整块静音。

合成回归可运行 `node --test tests/web_story*.test.mjs tests/web_prefetch_assets.test.mjs tests/web_remote_pak.test.mjs tests/web_opfs_cache.test.mjs`。复核上述网络结果时，启动本地游戏服务，然后执行 `node tests/web_story_streaming.mjs <自有的已解包初章脚本目录>`，目录内提供 `1001.bnr` 和 `1002.bnr`。

用 `node tests/web_asset_request_audit.mjs --assets build/web-local-paks --manifest build/web-upload/hf-manifest.json --expect-objects 84 --full-movie mv210.pak` 可对自有副本复核请求数和实际返回字节。对照包含 337 个代表性素材，另有 6 组长音频和 1 部完整影片，共 43,126 次逻辑读取。与提交 `24b936e` 相比，正文 Range 从 17,430 次降至 563 次。部分用例在长素材中途停止，计入随后预取后，传输总量从 491 MB 增至 636 MB。完整读取 231 MB 影片的请求从 884 次降到 59 次，两版传输字节相同。

### 声音连续性

浏览器使用独立混音线程，将立体声 PCM 写入共享环形缓冲。AudioWorklet 在音频渲染线程按设备采样率取样，网页主线程忙于画面或资源时仍可供声。在控制台执行 `wa2AudioStats()` 可查看设备采样率、已输出帧数、缓冲耗尽次数和缺失的音频帧数。

对使用半区交替补写的 DirectSound 流，网页音频设备只播放游戏已通过 Unlock 提交的新采样。资源加载阻塞时，已经准备好的声音继续播放。用完后该音轨停在下一个采样位置，补写后从该位置继续。普通静态循环音效沿用原来的循环方式。仅观察音频回调次数无法识别旧采样重复播放。

用真实标题曲的双声道 PCM 做了可重复的组件对照。第 8 秒起暂停解码补写 6 秒，未保护的双缓冲会把约 2 秒的旧声音回放三次。启用保护后，浏览器在现有采样耗尽时静音约 5 秒，补写后继续播放，两次复测的输出指纹均无回跳。第一次的浏览器设备时钟报告 5.8 毫秒缺口，第二次为零，两次的输出 FIFO 均未耗尽。复核命令见 `tests/web_bgm_timeline.mjs` 文件开头。

在同一台 macOS 机器、同一 Chromium 和同一份资源上，分别从游戏第 600 帧起采样标题音乐。每段 16 秒，采样率 44.1 kHz，只统计有声片段之间整块静音的次数。第二段在网页主线程上每隔 2.25 秒加入 65 毫秒工作，共 7 次。

| 条件 | 旧版静音次数 | 修复后静音次数 | 修复后缓冲耗尽次数 |
| --- | ---: | ---: | ---: |
| 正常播放 | 13 | 0 | 0 |
| 网页主线程间歇繁忙 | 14 | 0 | 0 |

可用 `node tests/web_audio_timing.mjs` 复测。该检查采集浏览器音频节点输出的统计量，未经过扬声器或耳机。

## 全新存档的片头和汉化范围

本篇沿用原游戏的章节解锁逻辑。使用本次包含 IC 的完整安装时，游戏标题里的“开始游戏”根据 `Sys.sav` 的全局进度决定章节入口。

| 进度 | “开始游戏”的结果 |
| --- | --- |
| 初始篇尚未通关 | 直接进入初始篇场景 `1001` |
| 已通关初始篇 | 可选初始篇或终章（Closing Chapter） |
| 已经进入过 coda | 可选初始篇、终章或 coda |

系统进度和剧情槽位分别保存。中途保存剧情后，选择“读取”可以继续；章节选择取决于通关进度，标题前的 OP 取决于剧情解锁的影片。

| 播放位置 | 本地高画质资源 | 已核实的内容 |
| --- | --- | --- |
| 全新存档，标题画面之前 | `mv000.pak` | 约 15 秒的标志短片。 |
| 点「开始游戏」，初始篇场景 `1001` | `IC/mv010.pak` | 约 51 秒的开场独白。日文写在视频像素里。短片结束后进入机场场景，中文脚本提供该场对白。 |
| 初始篇场景 `1002` 末尾 | `IC/mv020.pak` | 约 129 秒的正式 OP。剧情脚本在切换至 `1003` 前播放，并使用进度标志 202。该标志解锁后，游戏也可以在标题前播放它，直至后续章节的 OP 接替。 |

这份中文补丁中的 35 张散装图片、中文脚本包和字体包都与本地网页资源副本一致。补丁没有提供替换 `mv01` 的中文影片或对应的字幕轨。它自带的 `mv000.ass` 是标志短片上的汉化署名。本篇的额外语音字幕也没有这一段独白。以上结论限于此次使用的游戏和补丁版本。

可运行 `node tests/web_ic_opening.mjs --full` 复核正式 OP。该检查在独立的临时 Chromium 配置目录创建仅设置标志 202 的测试存档，启动游戏并等待影片自然结束。此次实测在确认至少 120 帧已提交时，219,298,311 字节的影片只读取了 1,672,191 字节。第 3,840 帧的影片时间和实际用时均为 127.966 秒；标志片与 OP 两次播放均正常结束，媒体图报告零跳过、零渲染错误。使用 `--restart` 时，程序还会核对游戏实际写回的音乐标志 104。关闭整个浏览器并重新启动后，该值和影片标志 202 均保留，游戏再次播放初始篇 OP。

## 资源如何到达游戏

| 读取路径 | 浏览器宿主行为 |
| --- | --- |
| 游戏模块 | 共享游戏和 SDL 窗口在应用 pthread 运行。网页主线程持有 WebGL 2 上下文并呈现画面，首次提交帧后页面更新状态。 |
| 只读资源 `/wa2` | WasmFS 把清单中的文件暴露为普通的可定位描述符。页面异步提供请求区间，调用文件 API 的线程等待结果。共享游戏代码继续使用原有的目录、文件指针和解压逻辑。 |
| 封包与媒体 | 游戏从 PAK 目录取得成员偏移，按需读取内容。压缩成员按原格式解压。媒体探测、寻址、解码沿用项目的 FFmpeg、音频和呈现路径。 |
| 网络与缓存 | 清单固定每个对象的路径、大小和强 ETag。读取器核对 HTTP 206、Content-Range、对象长度、ETag 和实际正文字节。内存或 OPFS 已覆盖请求区间时可直接复用。根目录和 IC 的 LAC 语音、音乐与音效按成员偏移读取。普通语音、短曲（≤1 MiB）及普通音效（≤4 MiB）从成员开头冷读时可一次取齐。长曲按 512 KiB、长音效按 2 MiB 流式加载。顺序播放分段曲目时会提前准备对应 B 段。连续读取的电影使用最多 4 MiB 的窗口。KCAP 和独立图片的前台读取最多合并至 8 MiB，KCAP 成员最多额外覆盖 1023 字节的 stdio 尾部补读。旧 OPFS 缓存有大量碎片时，读取器会合并同一窗口内的缺口。 |
| 可写数据 `/saves/wa2-main` | WasmFS 的 OPFS 后端承载本篇存档与配置，并通过共用的可写文件适配层处理。 |

在回环地址进行资源测试时可用 `?manifest=` 显式指定清单，参数值应做 URL 编码。正式站固定使用同源的 `/assets/manifest.json`，通过 COOP `same-origin`、COEP `require-corp` 和 CORP `same-origin` 响应头提供跨源隔离，WASM 返回 `application/wasm`。`globalThis.crossOriginIsolated` 必须为 `true`，以便 Wasm pthreads 使用共享内存。若游戏资源跨源，源站还须允许游戏域名跨源读取并向浏览器暴露 `Content-Range` 和 `ETag`。对象以原始 PAK 字节提供，避免透明重压缩改变偏移。清单示例、R2 配置和独立范围验证见[浏览器资源说明](WEB_PAK.md)。

## Cloudflare Worker 部署

正式域名为 `wa2.kisaki.love`。Wrangler 通过 Static Assets 发布 `build/web-game/site/` 的启动页和 WASM，通过 `/assets/*` 处理游戏资源。浏览器从同源清单取得带版本的文件路径。Worker 按清单记录的字节偏移访问 Hugging Face，并在服务端跟随 CDN 跳转。

部署使用拥有该域名的 Cloudflare 账号和 Wrangler 4。首次发布云存档时，按下方步骤准备凭据、数据库和存储桶，再更新现有 `white-album2-web` Worker。

Worker 把已校验的资源区间按清单版本、路径和起止字节写入访问者所在机房的边缘缓存，TTL 为一年。命中相同区间时直接返回 HTTP 206，响应头 `X-WA2-Cache` 提供命中状态。缓存可以提前淘汰。未带版本的清单响应在浏览器端最多缓存 60 秒。站点更新由 Static Assets 管理，入口和未带哈希的 JS、WASM 会重新验证。存档仍由当前站点的 OPFS 保存，从本机域名换到正式域名会使用独立的存档空间。

更新资源时，将发布好的 Hugging Face **清单提交**填入 Wrangler 配置的变量 `HF_MANIFEST_REVISION` 并重新部署。清单中的对象 URL 须固定到同一数据集里的具体 Git 提交。要继续服务旧页面，可将此前的清单提交保存在 `HF_PREVIOUS_MANIFEST_REVISIONS`（逗号分隔，最多八项）。[Cloudflare 边缘缓存](https://developers.cloudflare.com/workers/runtime-apis/cache/) · [Workers 自定义域名](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

### 配置云存档服务

**1. 创建 GitHub OAuth App。** 在 GitHub 的 Settings → Developer settings → OAuth Apps 中选择 New OAuth App，填写下表。注册后复制 Client ID，再点 Generate a new client secret。Worker 使用这两个 OAuth 凭据，由它在用户授权后换取 access token。项目无需创建 Personal Access Token。 [GitHub OAuth App 文档](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

| GitHub 字段 | 填写内容 |
| --- | --- |
| Application name | `WHITE ALBUM2 Cloud Saves` |
| Homepage URL | `https://wa2.kisaki.love/` |
| Authorization callback URL | `https://wa2.kisaki.love/api/cloud-save/v1/auth/callback` |

**2. 配置 Worker 密钥。** 在 `hosts/web-worker/.env.production` 中写入下列三项。该文件已被 Git 忽略，部署时交给 Wrangler 写入 Worker Secrets。用 `openssl rand -hex 32` 生成会话密钥，后续部署沿用同一个值。

```dotenv
GITHUB_OAUTH_CLIENT_ID=刚才的_Client_ID
GITHUB_OAUTH_CLIENT_SECRET=刚才生成的_Client_Secret
CLOUD_SAVE_SESSION_SECRET=openssl_生成的_64_位十六进制字符串
```

也可以在 Cloudflare 的 Workers & Pages → `white-album2-web` → Settings → Variables and Secrets 中，把这三项逐个添加为 Secret。使用控制台时，发布源码的命令可以省略 `--secrets-file`。本地开发使用同目录的 `.dev.vars`。账号密码采用 Workers 原生 Web Crypto 的 PBKDF2-HMAC-SHA-256，每个密码使用独立随机盐和 100,000 轮迭代。 [Workers Secrets 文档](https://developers.cloudflare.com/workers/configuration/secrets/) · [Workers Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)

**3. 一次性准备 D1 和私有 R2。** 从项目根目录运行以下命令。Wrangler 未登录时先执行 `wrangler login`。如果同名资源已经存在，复用现有资源。R2 桶保持私有，由 Worker 绑定读写。

```sh
wa2_worker_config=hosts/web-worker/wrangler.jsonc
wrangler whoami
wrangler d1 create white-album2-cloud-save --config "$wa2_worker_config"
wrangler r2 bucket create white-album2-cloud-save --config "$wa2_worker_config"
```

将 D1 返回的 UUID 写进 `hosts/web-worker/wrangler.jsonc` 中已有的 `CLOUD_SAVE_DB` 条目的 `database_id`，保留其 `migrations_dir`。然后应用两项迁移。

```sh
wrangler d1 migrations apply CLOUD_SAVE_DB --remote --config "$wa2_worker_config"
```

**4. 更新正式站。** 当前 `build/web-game/site/` 已有同版本的 `wa2-game.mjs` 和 `wa2-game.wasm` 时，只需重新配置 CMake 来刷新网页静态文件。首次构建、缺少启动包或游戏产物时，在 CMake 配置之后运行 `nice -n 10 cmake --build build/web-game --target wa2-web-release -j1`。

```sh
nice -n 10 cmake -S hosts/web-game -B build/web-game
wrangler deploy --config "$wa2_worker_config" --keep-vars \
  --secrets-file hosts/web-worker/.env.production
curl -fsS https://wa2.kisaki.love/api/cloud-save/v1/auth/session
```

`--keep-vars` 保留现有 Worker 的站点变量。未登录请求应返回 `{"state":"signed-out"}`。再打开启动页的「存档管理」，实际走一次 GitHub 验证和初次设密，退出后用站内登录名和密码重新登录。Worker 通过 `/api/cloud-save/v1/` 提供云存档接口，并定时清理过期会话和暂存上传。 [Wrangler 配置](https://developers.cloudflare.com/workers/wrangler/configuration/) · [D1 迁移](https://developers.cloudflare.com/d1/reference/migrations/)

组件测试可以用 `node --test tests/web_cloud*.test.mjs tests/web_save*.test.mjs` 运行。浏览器联调脚本 `tests/web_cloud_browser.mjs` 接收回环地址上的临时 Worker，需要预先应用本地迁移并提供合成的 `fixture` 测试账号。它只操作启动页和临时 OPFS。

## 构建游戏目标

下面是 POSIX shell 命令。需要 Emscripten SDK、CMake、Ninja、GNU Make、Python 3 和 Node.js。本次宿主开发使用 Emscripten 6.0.5。先在工作树中准备该版本的私有共享游戏输入，再在仓库根目录执行。

```sh
export EMCC_CORES=1 BINARYEN_CORES=1 CMAKE_BUILD_PARALLEL_LEVEL=1
nice -n 10 python3 scripts/build_web_media.py
nice -n 10 emcmake cmake -S hosts/web-game -B build/web-game -G Ninja -DCMAKE_BUILD_TYPE=Release
nice -n 10 cmake --build build/web-game --target wa2-game --parallel 1
```

输出目录是 `build/web-game/site/`。其中 `wa2-game.mjs` 是加载器，`wa2-game.wasm` 包含共享游戏函数和初始数据。授权决定这些产物和游戏资源可向谁提供。[项目许可范围](../NOTICE.md)

### 从授权输入重建共享代码

现有宿主使用本篇 SHA-256 `246a263b965147a274fa59cdd7a72f6be10ba063d8cf4e61e74baefb56f29327`。公开仓库包含生成器、手写运行时、平台适配和校验规则。构建还需要 `generated/shared-aot`、`generated/static-data`、`generated/codepages` 和 `generated/graphics-abi` 中的配套文件。已有受权生成树可以直接复用，配置阶段会列出缺失的关键输入。

要从头恢复，静态分析使用本地授权副本。持有对应修订的 Main 重链接材料时，可先用恢复脚本从 0.2.128 整合重链接包中取出本篇镜像并核对 SHA。以下示例将副本存放在忽略的 `build/web-inputs/release/`。

```sh
python3 scripts/analysis/restore_release_image.py /path/to/WA2-0.2.128-special-aot-relink.zip \
  --output build/web-inputs/release/WA2_chs.exe
```

1. 准备 WinRecomp 所用的 Zydis 提交 `a2278f1d254e492f6a6b39f6cb5d1f5d515659dc` 和 Zycore 提交 `0b2432ced0884fd152b471d97ecf0258ff4d859f`。将其目录传给下列 CMake 命令以构建静态分析工具和已解码操作数发射器。[工具依赖与固定版本](../tools/WindowsRecompTool-main/NOTICE.md)

```sh
nice -n 10 cmake -S scripts/analysis/winrecomp -B build/web-winrecomp -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DWA2_ZYDIS_SOURCE=/path/to/zydis -DZYAN_ZYCORE_PATH=/path/to/zycore
nice -n 10 cmake --build build/web-winrecomp --parallel 1 --target winrecomp emit_cached_operands
nice -n 10 python3 scripts/generate_project.py --tool build/web-winrecomp/winrecomp \
  --input build/web-inputs/release/WA2_chs.exe
nice -n 10 python3 scripts/prepare_static_data.py --image-copy build/web-inputs/release/WA2_chs.exe --chunks-only
```

2. 使用 Ghidra 12.1.4、JDK 21，以及与本机匹配的 Ghidra 原生 decompiler 恢复函数记录和指令列表。恢复脚本写入 `build/source-analysis/functions-typed/` 和 `build/cached-listing/`。随后校验回调、生成所有 AOT 宿主共用的函数，并建立初始数据与派生的渲染、语言、进度、文字单元。

```sh
nice -n 10 python3 scripts/analysis/prepare_web_listing.py \
  --image build/web-inputs/release/WA2_chs.exe --ghidra /path/to/ghidra_12.1.4_PUBLIC --jdk /path/to/jdk21
nice -n 10 python3 scripts/recover_cached_callbacks.py --emitter build/web-winrecomp/emit_cached_operands
nice -n 10 python3 scripts/generate_shared_aot.py
nice -n 10 python3 scripts/prepare_static_data.py --image-copy build/web-inputs/release/WA2_chs.exe
nice -n 10 python3 scripts/prepare_shared_text_flow.py
```

3. 准备共用代码页、Windows NLS 快照和图形 ABI 声明。NLS 恢复脚本接收本篇重链接包中的 `android/archives/libwa2_function_process.a` 及同一包的 `manifest.json`，并核对库的哈希。图形声明使用项目支持的 MinGW 头文件；非 Windows 主机上的 Clang 从静态对象的常量取值。

```sh
nice -n 10 python3 scripts/generate_codepages.py
nice -n 10 python3 scripts/recover_web_nls.py /path/to/libwa2_function_process.a /path/to/manifest.json
nice -n 10 python3 scripts/generate_graphics_abi.py --sdk /path/to/any-windows-any --clang /path/to/clang
```

本次共享代码恢复得到 139,987 条有对应初级 C++ 的指令，回调核验包含 96,614 次现有 C++ 指令体对照。最终 AOT 接纳 1,750 个函数、122,950 个指令位置，另有 181 个候选函数处于延后状态。未知目标按共用运行时的规则报告。章节、结局及设备上的完整流程仍需单独验收。
