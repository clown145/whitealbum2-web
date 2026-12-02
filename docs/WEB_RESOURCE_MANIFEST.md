# 浏览器资源清单与 HTTP Range

本篇浏览器版和 [PAK 查看器](WEB_PAK.md)使用同一版本的资源清单。清单列出资源路径、位置、字节数和强 ETag。文件布局沿用原游戏的根目录和 `IC/`。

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

- `path` 是相对于资源挂载根目录的路径，使用 `/`。清单校验拒绝绝对路径、重复路径和 `..`。
- `url` 可以是 HTTP(S) 地址，也可以相对于**清单最终地址**。`size` 是完整对象的字节数。`etag` 是源站实际返回的强 ETag，值内包含双引号。
- 完整游戏默认在同源 `/assets/manifest.json` 取清单。`?manifest=` 调试参数只在回环地址有效，参数值请做 URL 编码。查看器可在界面填写清单 URL，并可在非回环站点接受该参数。
- 更新或替换对象时，同步提供与新对象匹配的清单。使用本地副本服务时，修改资源后重启服务生成新清单。

## HTTP 要求

- 页面、WASM 与工作脚本远端使用 HTTPS。本地调试可使用回环 HTTP。宿主响应提供 `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`、`Cross-Origin-Resource-Policy: same-origin`，WASM 使用 `application/wasm`。页面启动时须有 `globalThis.crossOriginIsolated === true`。
- 资源源站接受单区间 `Range: bytes=start-end`，并返回 `206 Partial Content`、准确的 `Content-Range` 和强 `ETag`。正文长度必须与请求覆盖的区间相符。按原包偏移读取的对象需关闭透明重压缩和自动内容转换。
- 跨域资源需要允许游戏站点 Origin 发起 `GET` 和 `Range`，按需暴露 `Content-Range`、`ETag`、`Content-Encoding`。清单跨域时其响应也须允许页面读取。

客户端遇到对区间请求返回的整包 `200` 会取消响应。大小、ETag、区间和实际正文不匹配的响应会作为读取错误处理。保持对象的原始字节和版本固定，才能复用浏览器或代理的区间缓存。
