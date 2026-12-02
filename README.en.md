# WHITE ALBUM2 for browsers

[简体中文](README.md) · **English** · [Live demo](https://wa2.kisaki.love/)

This fork runs **WHITE ALBUM2 Main** in the browser. WebAssembly uses the same AOT game code as the upstream Windows and Android hosts. The browser reads your original PAK files on demand and keeps saves in the current site's private browser storage (OPFS). You can exchange save ZIPs with the PC game or enable cloud saves on your own deployment. Special Contents has no browser host yet.

## Use

1. Provide your own complete Main resource directory, including the original `IC/` layout and PAK names. The launcher offers Simplified Chinese, Japanese, English and Ukrainian text. Its choices depend on the resource manifest. Startup has been verified with the Chinese and Japanese resources.
2. Follow the [build guide](docs/WEB_BUILD.md) and [local run instructions](docs/WEB_GAME.md#本机运行), or [self-host the site](docs/WEB_DEPLOY.md). Use a browser that provides a secure context, cross-origin isolation, WebAssembly threads, WebGL 2, Web Audio and OPFS. Some in-app browsers and Android WebViews lack required APIs.
3. Open **Manage saves** on the launcher to import, export or back up progress. Download a save ZIP before moving to a different browser, hostname or port, then import it at the new site.

## Develop

A public checkout can run synthetic tests and build the standalone PAK viewer. A full browser game build also requires an authorized shared AOT source tree and initial data. Keep original game files, private generated inputs and game-derived release files in a local or authorized distribution environment.

- [Build, synthetic tests and authorized inputs](docs/WEB_BUILD.md)
- [Running the game, supported resources and saves](docs/WEB_GAME.md)
- [Deployment, HTTP Range protocol and cloud saves](docs/WEB_DEPLOY.md)
- [Browser architecture](docs/WEB_ARCHITECTURE.md) · [PAK viewer](docs/WEB_PAK.md) · [Upstream and development history](docs/HISTORY.md)

Original project code and documentation use the [MIT license](LICENSE). The original game, translation patches and dependencies retain their respective terms. See the [license scope](NOTICE.md) and [third-party notices](THIRD_PARTY_NOTICES.md).
