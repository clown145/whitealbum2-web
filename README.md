# WHITE ALBUM2 浏览器版

**简体中文** · [English](README.en.md) · [在线演示](https://wa2.kisaki.love/)

这是 WHITE ALBUM2 **本篇**（Main）的浏览器 fork。它通过 WebAssembly 运行与上游 Windows、Android 版本共用的 AOT 游戏代码。网页按需读取你提供的原版 PAK，存档保存在当前浏览器和站点的 OPFS 中，可导入和导出 PC 存档 ZIP。自托管可选配云存档。Special Contents 的浏览器支持尚未接入。

## 使用

1. 准备自己的完整本篇资源目录，保留原有 `IC/` 子目录和 PAK 文件名。页面根据资源清单提供语言选项。网页文案有中文、日文、英语、乌克兰语四套，已有启动验证覆盖中文和日文资源。
2. 按[本机构建](docs/WEB_BUILD.md)和[运行说明](docs/WEB_GAME.md#本机运行)启动，或用[部署说明](docs/WEB_DEPLOY.md)自托管。浏览器需要安全上下文、跨源隔离、WebAssembly 线程、WebGL 2、Web Audio 和 OPFS。系统 WebView 或应用内浏览器可能缺少启动所需的接口。
3. 从启动页打开「存档管理」导入、导出或备份。更换域名、端口或浏览器前，先下载存档 ZIP，再到新站点导入。

## 开发

公开源码可用于运行合成测试和构建独立 PAK 查看器。完整浏览器游戏还需要经授权准备的共享 AOT 生成树和初始数据。原游戏文件、私有生成树和游戏派生发布产物留在本地或经授权的分发环境。

- [构建、合成测试和授权输入](docs/WEB_BUILD.md)
- [运行、资源语言与存档](docs/WEB_GAME.md)
- [部署、HTTP Range 协议与云存档](docs/WEB_DEPLOY.md)
- [浏览器架构](docs/WEB_ARCHITECTURE.md) · [PAK 查看器](docs/WEB_PAK.md) · [上游与开发记录](docs/HISTORY.md)

项目原创代码和文档采用 [MIT](LICENSE)。游戏、补丁和第三方组件各自适用其许可。见[许可范围](NOTICE.md)和[第三方声明](THIRD_PARTY_NOTICES.md)。
