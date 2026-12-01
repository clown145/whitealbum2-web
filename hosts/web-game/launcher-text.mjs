// Browser controls and startup diagnostics. The game's own text comes from the mounted resources.
export const languageNames = Object.freeze({
    'zh-CN': '简体中文', 'ja-JP': '日本語', 'en-US': 'English', 'uk-UA': 'Українська'
});

export const launcherText = {
    'zh-CN': {
        pageTitle: 'WHITE ALBUM2 本篇', edition: '本篇', language: '游戏语言', saved: '进度保存在此浏览器',
        start: '开始游戏', loading: '正在加载…', checkAgain: '重新检查资源', preparing: '正在准备…',
        retry: '重试启动', back: '返回启动设置', reload: '重新加载', bootError: '启动器加载失败，请检查网络后重试。',
        touch: '游玩时轻点屏幕顶边，或从顶边下滑，可打开菜单。', progress: '准备开场资源',
        stage: '游戏', canvas: '游戏画面', rotate: '横持手机可放大游戏画面',
        closeMenu: '关闭游戏菜单', menu: '游戏菜单', secondary: '游戏右键', settings: '启动设置',
        isolated: '请使用 HTTPS 或 localhost，并启用 COOP/COEP 跨源隔离。', webgl: '此浏览器缺少 WebGL 2。',
        storage: '此浏览器不支持存档所需的 OPFS。', openStorage: '无法打开存档空间。请检查站点存储权限和剩余空间。',
        manifestUrl: '请使用 HTTP 或 HTTPS 的资源清单地址。', catalogError: '无法读取游戏资源清单。',
        noPacks: '这份清单中没有可用的剧本和字体组合。', runtimeError: '无法加载游戏运行环境。',
        timeout: '准备超时，请检查网络后重试。', audio: '此浏览器不支持 Web Audio。',
        loadRuntime: '正在加载游戏运行环境…', loadOpening: '正在准备开场资源…', openingError: '开场资源未准备完成，请重试。已校验的包可以继续使用。',
        loadGame: '正在载入游戏…', entering: '正在进入游戏…', unknownFile: '未知资源包序号。',
        aborted: '游戏已中止。', exitCode: '游戏退出，返回值', exited: '游戏已退出。'
    },
    'ja-JP': {
        pageTitle: 'WHITE ALBUM2 本編', edition: '本編', language: 'ゲームの言語', saved: 'セーブデータはこのブラウザに保存されます',
        start: 'ゲームを始める', loading: '読み込み中…', checkAgain: 'データを再確認', preparing: '準備中…',
        retry: 'もう一度起動', back: '起動設定に戻る', reload: '再読み込み', bootError: 'ランチャーを読み込めません。接続を確認してください。',
        touch: 'プレイ中は画面の上端をタップするか、上端から下にスワイプするとメニューが開きます。', progress: '起動データの準備',
        stage: 'ゲーム', canvas: 'ゲーム画面', rotate: '端末を横向きにすると大きく表示できます',
        closeMenu: 'ゲームメニューを閉じる', menu: 'ゲームメニュー', secondary: '右クリック', settings: '起動設定',
        isolated: 'HTTPS または localhost で開き、COOP/COEP によるオリジン間分離を有効にしてください。', webgl: 'このブラウザは WebGL 2 に対応していません。',
        storage: 'このブラウザはセーブに必要な OPFS に対応していません。', openStorage: 'セーブ領域を開けません。サイトの保存権限と空き容量を確認してください。',
        manifestUrl: 'ゲームデータ一覧には HTTP または HTTPS の URL を指定してください。', catalogError: 'ゲームデータ一覧を読み込めません。',
        noPacks: '使用できるシナリオとフォントの組み合わせがありません。', runtimeError: 'ゲームの実行環境を読み込めません。',
        timeout: '準備がタイムアウトしました。接続を確認してもう一度お試しください。', audio: 'このブラウザは Web Audio に対応していません。',
        loadRuntime: '実行環境を読み込み中…', loadOpening: '起動データを準備中…', openingError: '起動データの準備に失敗しました。確認済みのデータは再利用できます。',
        loadGame: 'ゲームを読み込み中…', entering: 'ゲームを起動中…', unknownFile: '不明なリソース番号です。',
        aborted: 'ゲームが中断されました。', exitCode: '終了コード', exited: 'ゲームを終了しました。'
    },
    'en-US': {
        pageTitle: 'WHITE ALBUM2 · Main story', edition: 'Main story', language: 'Game language', saved: 'Progress is saved in this browser',
        start: 'Start game', loading: 'Loading…', checkAgain: 'Check files again', preparing: 'Preparing…',
        retry: 'Try again', back: 'Back to launcher', reload: 'Reload', bootError: 'The launcher could not load. Check your connection and try again.',
        touch: 'Tap the top edge or swipe down from it to open the menu during play.', progress: 'Preparing opening files',
        stage: 'Game', canvas: 'Game display', rotate: 'Turn your phone sideways for a larger picture',
        closeMenu: 'Close game menu', menu: 'Game menu', secondary: 'Right click', settings: 'Launch settings',
        isolated: 'Open over HTTPS or localhost with COOP/COEP isolation enabled.', webgl: 'This browser does not support WebGL 2.',
        storage: 'This browser lacks the OPFS storage required for saves.', openStorage: 'Cannot open save storage. Check site permissions and available space.',
        manifestUrl: 'Use an HTTP or HTTPS URL for the resource manifest.', catalogError: 'Could not read the game resource manifest.',
        noPacks: 'These files contain no supported script and font pair.', runtimeError: 'Could not load the game runtime.',
        timeout: 'Preparation timed out. Check your connection and try again.', audio: 'This browser does not support Web Audio.',
        loadRuntime: 'Loading the game runtime…', loadOpening: 'Preparing opening files…', openingError: 'The opening files are incomplete. Retry to reuse the verified downloads.',
        loadGame: 'Loading game…', entering: 'Starting game…', unknownFile: 'Unknown resource index.',
        aborted: 'The game stopped.', exitCode: 'Game exit code', exited: 'Game closed.'
    },
    'uk-UA': {
        pageTitle: 'WHITE ALBUM2 · Основна гра', edition: 'Основна гра', language: 'Мова гри', saved: 'Прогрес зберігається в цьому браузері',
        start: 'Почати гру', loading: 'Завантаження…', checkAgain: 'Перевірити файли', preparing: 'Підготовка…',
        retry: 'Спробувати ще раз', back: 'До налаштувань запуску', reload: 'Оновити сторінку', bootError: 'Не вдалося завантажити сторінку запуску. Перевірте з’єднання.',
        touch: 'Під час гри торкніться верхнього краю екрана або проведіть від нього вниз, щоб відкрити меню.', progress: 'Підготовка початкових файлів',
        stage: 'Гра', canvas: 'Екран гри', rotate: 'Поверніть телефон горизонтально, щоб збільшити зображення',
        closeMenu: 'Закрити меню гри', menu: 'Меню гри', secondary: 'Правий клік', settings: 'Налаштування запуску',
        isolated: 'Відкрийте гру через HTTPS або localhost з увімкненою ізоляцією COOP/COEP.', webgl: 'Цей браузер не підтримує WebGL 2.',
        storage: 'Цей браузер не підтримує сховище OPFS, потрібне для збережень.', openStorage: 'Не вдалося відкрити сховище. Перевірте дозволи сайту та вільне місце.',
        manifestUrl: 'Вкажіть HTTP або HTTPS адресу списку ресурсів.', catalogError: 'Не вдалося прочитати список ресурсів гри.',
        noPacks: 'Серед цих файлів немає сумісної пари сценарію та шрифту.', runtimeError: 'Не вдалося завантажити середовище гри.',
        timeout: 'Час підготовки вичерпано. Перевірте з’єднання та спробуйте ще раз.', audio: 'Цей браузер не підтримує Web Audio.',
        loadRuntime: 'Завантаження середовища гри…', loadOpening: 'Підготовка початкових файлів…', openingError: 'Початкові файли ще не готові. Повторіть спробу, перевірені файли буде використано знову.',
        loadGame: 'Завантаження гри…', entering: 'Запуск гри…', unknownFile: 'Невідомий номер ресурсу.',
        aborted: 'Гру перервано.', exitCode: 'Код завершення гри', exited: 'Гру закрито.'
    }
};

export function savedLanguage() {
    try {
        const saved = localStorage.getItem('wa2-language');
        if (Object.hasOwn(launcherText, saved)) return saved;
    } catch { /* Site preferences are optional. */ }
    return 'zh-CN';
}

export function setPageLanguage(tag) {
    const text = launcherText[tag];
    document.documentElement.lang = tag;
    document.title = text.pageTitle;
    for (const node of document.querySelectorAll('[data-text]')) node.textContent = text[node.dataset.text];
    for (const node of document.querySelectorAll('[data-label]')) node.setAttribute('aria-label', text[node.dataset.label]);
    return text;
}
