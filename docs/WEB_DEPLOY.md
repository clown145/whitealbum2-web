# 浏览器版自托管

部署浏览器版需要经授权的 WebAssembly 产物，以及允许向目标访问者提供的资源。默认站点使用 HTTP Range 按需加载和本地存档。Cloudflare Worker 可作为静态站点、资源代理和可选的云存档后端。

## 准备站点

完成[完整浏览器构建](WEB_BUILD.md#构建完整游戏)后，从仓库根目录执行：

```sh
nice -n 10 cmake --build build/web-game --target wa2-web-deploy --parallel 1
```

部署产物在 `build/web-game/deploy/`。每次组装以明确列出的静态文件为准。默认配置关闭云存档和开场预载，采用项目自带的启动页素材。对于已经构建的 WASM，可单独重组站点，无需重建游戏：

```sh
node scripts/stage_web_site.mjs deploy --wasm-dir build/web-game/site --output build/web-game/deploy
```

从旧分支迁移部署时，将已有配置的静态目录由 `site/` 指向 `deploy/`，并为现有域名显式填入原资源源站和需要继续提供的可选功能。

自定义站点配置可用 `--site-config /absolute/path/to/site-config.mjs`，或在 CMake 配置时设 `-DWA2_WEB_SITE_CONFIG=/absolute/path/to/site-config.mjs`。该模块是公开网页的一部分，只填功能选项。站点密钥保存在后端配置中。

## 自有 HTTP 服务

从站点根路径提供整个 `build/web-game/deploy/`，并在同源 `/assets/manifest.json` 提供资源清单。PAK 与站点的静态文件分别管理。自己的 HTTP 源站可以直接提供游戏资源，也可把请求代理到符合要求的对象存储。参见[清单格式、跨源隔离和 HTTP Range 要求](WEB_RESOURCE_MANIFEST.md)。部署后先检查首页与 WASM 的响应头，再用实际清单对象的有限区间核对 `206`、`Content-Range`、强 ETag 和 MIME 类型。

## Cloudflare Worker

从仓库根目录复制配置模板，保留配置相对路径。

```sh
cp hosts/web-worker/wrangler.jsonc hosts/web-worker/wrangler.local.jsonc
```

在这份本地配置中填写自己的 Worker 名称，显式启用自定义域名或 `workers.dev`。使用 Hugging Face 资源代理时，配置 `HF_DATASET` 为自己可提供给访问者的数据集 `owner/repo`，`HF_MANIFEST_REVISION` 为发布清单的 40 位小写 Git 提交。清单对象 URL 须固定到同一数据集中的具体提交。可通过 `HF_PREVIOUS_MANIFEST_REVISIONS` 保留至多八个旧清单提交，使用逗号分隔。若资源由其他 HTTP 服务提供，使用前述自托管方式。

```sh
wrangler deploy --config hosts/web-worker/wrangler.local.jsonc
```

清单的公开路径固定为 `/assets/manifest.json`。资源路径携带清单版本，Worker 校验对象和区间后再应答。域名、账号绑定与发布操作由各站点维护。

## 可选云存档

在 Cloudflare 配置中启用 `CLOUD_SAVE_DB`、`CLOUD_SAVE_BUCKET` 和定时清理，按模板设置自己创建的 D1 ID、私有 R2 桶及迁移目录。创建 GitHub OAuth App，Homepage URL 填站点地址，回调为 `https://<你的站点>/api/cloud-save/v1/auth/callback`。在 Worker Secrets 中设置 `GITHUB_OAUTH_CLIENT_ID`、`GITHUB_OAUTH_CLIENT_SECRET` 和 `CLOUD_SAVE_SESSION_SECRET`。会话密钥可用 `openssl rand -hex 32` 生成。日常部署沿用同一站点的密钥以保留会话。

```sh
wrangler d1 migrations apply CLOUD_SAVE_DB --remote --config hosts/web-worker/wrangler.local.jsonc
```

在本机站点配置模块中启用云功能，并用上一节的配置选项组装站点后发布：

```js
export const siteConfig = { cloudSave: true, startup: null };
```

部署后先用站点的 `/api/cloud-save/v1/auth/session` 核对未登录状态，再用自己的测试账号完成 GitHub 验证、设密、重新登录和存档往返。客户端仍使用 OPFS 承载正在游玩的存档。需迁移到另一站点时，通过「存档管理」下载 ZIP。[云存档使用说明](WEB_GAME.md#可选云存档)

## 可选开场预载和标题素材

标题素材和开场预载均可在获得发布授权后单独启用。标题素材使用 `--title-resources /absolute/path/to/paks`，对应 CMake 缓存项 `WA2_WEB_TITLE_RESOURCES`，需要 `cwebp`。

开场预载需要一份与资源逐字节匹配的区间配置。使用自己的清单和资源版本时，传 `--startup-profile /absolute/path/to/ranges.json`。省略此参数时使用仓库内针对特定资源版本的 `config/web_startup_ranges.json`。可先在忽略的本地目录预生成并读取索引摘要：

```sh
python3 scripts/build_web_startup.py --resources /absolute/path/to/paks \
  --profile /absolute/path/to/ranges.json --output build/web-startup-preview
```

在站点配置的 `startup` 对象中填入生成索引的 `manifestRevision`、`assetRevision` 和命令输出的 `indexHash`（`index.json` 的 SHA-256）。随后带上站点配置、资源和区间配置重组站点：

```sh
node scripts/stage_web_site.mjs deploy --wasm-dir build/web-game/site --output build/web-game/deploy \
  --site-config /absolute/path/to/site-config.mjs --startup-resources /absolute/path/to/paks \
  --startup-profile /absolute/path/to/ranges.json
```

CMake 对应缓存项是 `WA2_WEB_SITE_CONFIG`、`WA2_WEB_STARTUP_RESOURCES`、`WA2_WEB_STARTUP_PROFILE`。组装时会核对索引版本和摘要。部署后保持同版的站点、启动包、资源清单和对象。更换资源时可先使用默认的 HTTP Range 路径，再核验新版本的区间配置。

## 发布范围

源码仓库保持可公开审核。发布的 WASM 包含游戏派生函数与初始数据，开场包是原 PAK 中的区间，生成的标题图来自游戏归档。发布前需确认目标受众的分发权限。源码许可见 [NOTICE](../NOTICE.md)。浏览器 WASM 静态链接 FFmpeg，公开分发需要按相应条款准备匹配的 FFmpeg 源码、配置和可重新链接材料；仓库内已有的 APK/EXE 重链接材料对应各自平台。[第三方声明](../THIRD_PARTY_NOTICES.md)
