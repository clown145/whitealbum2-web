# 从授权的 Main 输入重建共享 AOT

现有宿主使用本篇 SHA-256 `246a263b965147a274fa59cdd7a72f6be10ba063d8cf4e61e74baefb56f29327`。公开仓库包含生成器、手写运行时、平台适配和校验规则。构建还需要 `generated/shared-aot`、`generated/static-data`、`generated/codepages` 和 `generated/graphics-abi` 中的配套文件。已有授权生成树可以直接复用，配置阶段会列出缺失的关键输入。

这是一项单独的维护工作。仅在获得明确授权后，才能对匹配此 SHA 的本地 Main 副本做静态分析。日常浏览器构建直接使用已准备的生成树。持有对应修订的 Main 重链接材料时，可先用恢复脚本从 0.2.128 整合重链接包中取出本篇镜像并核对 SHA。以下示例将副本存放在忽略的 `build/web-inputs/release/`。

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
