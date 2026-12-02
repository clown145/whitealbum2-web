// Browser controls and startup diagnostics. The game's own text comes from the mounted resources.
export const languageNames = Object.freeze({
    'zh-CN': '简体中文', 'ja-JP': '日本語', 'en-US': 'English', 'uk-UA': 'Українська'
});

const launcherText = {
    'zh-CN': {
        manageSaves: '存档管理', closeSaves: '关闭存档管理', importSaves: '导入存档', chooseSaves: '选择文件',
        importHint: '单个 .sav 文件将放入本篇目录。', dropSaves: '将 .sav 或 ZIP 拖到这里',
        exportSaves: '导出备份', downloadBackup: '下载 ZIP', exportHint: '将手动存档、快速存档和解锁进度打包为 ZIP。',
        reviewImport: '确认导入', cancelImport: '取消', replaceImport: '覆盖并导入', doImport: '导入',
        saveSummary: '共 {count} 个文件，其中 {overwrites} 个会覆盖已有存档。', existingSave: '覆盖', newSave: '新增',
        checkingSaves: '正在检查文件…', writingSaves: '正在写入存档…', packingSaves: '正在准备备份…', retryDownload: '再次下载',
        importedSaves: '已导入 {count} 个存档文件。', exportedSaves: '备份已就绪，共 {count} 个文件。', emptySaves: '当前浏览器里还没有本篇存档。',
        transferUnavailable: '此浏览器无法安全访问本机存档。请用支持 OPFS 和 Web Locks 的普通标签页打开。',
        transferBusy: '另一个标签页正在游玩或管理存档。请先退出游戏或关闭存档管理，然后重试。',
        invalidSave: '所选文件不是受支持的本篇存档。', invalidZip: '无法读取此 ZIP。请使用未加密的标准 ZIP 或直接选择 .sav 文件。',
        badPath: '压缩包包含不受支持的存档路径。', duplicateSave: '所选文件中有重复的目标存档。', saveLimit: '这批文件超过了存档导入限制。',
        savesChanged: '目录中的存档已更改，请重新选择文件。', restoreFailed: '写入失败，部分原存档未能恢复。请检查存档并使用备份还原。',
        storageFull: '存储空间不足，请腾出空间后重试。', transferFailed: '无法完成存档操作。请检查站点存储权限后重试。',
        pageTitle: 'WHITE ALBUM2 本篇', edition: '本篇', versionLabel: '浏览器版', language: '游戏语言', saved: '进度保存在此浏览器',
        start: '开始游戏', loading: '正在加载…', checkAgain: '重新检查资源', preparing: '正在准备…',
        busySaves: '存档管理正在使用中。请先关闭存档管理，再启动游戏。',
        saveRecoveryError: '上次存档导入中断。请将此浏览器更新至支持 Web Locks 的版本，再重试恢复存档。',
        retry: '重试启动', back: '返回启动设置', reload: '重新加载', bootError: '启动器加载失败，请检查网络后重试。',
        touch: '轻点屏幕顶边或从顶边下滑打开菜单。双指轻点游戏画面相当于右键。',
        stage: '游戏', canvas: '游戏画面',
        portraitFullscreenHint: '轻点屏幕顶边，在「画面设置」中切换全屏。', portraitMenuHint: '轻点屏幕顶边打开游戏菜单。',
        closeMenu: '关闭游戏菜单', menu: '游戏菜单', secondary: '游戏右键',
        enterFullscreen: '全屏', exitFullscreen: '退出全屏', mute: '静音', muteBackground: '后台自动静音',
        secureContext: '请通过 HTTPS 打开游戏。本机调试也可使用 localhost。',
        isolated: '当前页面未启用跨源隔离。若使用系统 WebView 或应用内浏览器，请复制网址到独立 Chrome 打开。自行部署时请检查 COOP/COEP 响应头。',
        sharedMemory: '当前浏览器内核缺少游戏所需的 WebAssembly 共享内存。请用最新版 Chrome 等独立浏览器打开。',
        webgl: '此浏览器缺少 WebGL 2。',
        storage: '此浏览器不支持存档所需的 OPFS。', openStorage: '无法打开存档空间。请检查站点存储权限和剩余空间。',
        manifestUrl: '请使用 HTTP 或 HTTPS 的资源清单地址。', catalogError: '无法读取游戏资源清单。',
        noPacks: '这份清单中没有可用的剧本和字体组合。', runtimeError: '无法加载游戏运行环境。',
        timeout: '准备超时，请检查网络后重试。', audio: '此浏览器不支持 Web Audio。', audioWorklet: '此浏览器不支持游戏音频所需的 AudioWorklet。',
        manifestPhase: '正在校验资源清单…', runtimePhase: '正在加载游戏运行环境…', openingPhase: '正在准备开场包…',
        openingError: '开场资源未准备完成，请重试。已校验的包可以继续使用。',
        loadGame: '正在载入游戏…', entering: '正在进入游戏…', unknownFile: '未知资源包序号。',
        aborted: '游戏已中止。', exitCode: '游戏退出，返回值', exited: '游戏已退出。'
    },
    'ja-JP': {
        manageSaves: 'セーブ管理', closeSaves: 'セーブ管理を閉じる', importSaves: 'セーブの取り込み', chooseSaves: 'ファイルを選ぶ',
        importHint: '個別の .sav は本編フォルダーに入ります。', dropSaves: '.sav または ZIP をここにドロップ',
        exportSaves: 'バックアップ', downloadBackup: 'ZIP を保存', exportHint: '通常セーブ、クイックセーブ、解放状況を ZIP にまとめます。',
        reviewImport: '取り込みの確認', cancelImport: 'キャンセル', replaceImport: '上書きして取り込む', doImport: '取り込む',
        saveSummary: '全 {count} 件のうち、既存の {overwrites} 件を上書きします。', existingSave: '上書き', newSave: '新規',
        checkingSaves: 'ファイルを確認中…', writingSaves: 'セーブを書き込み中…', packingSaves: 'バックアップを準備中…', retryDownload: '再ダウンロード',
        importedSaves: '{count} 件を取り込みました。', exportedSaves: '{count} 件のバックアップを準備しました。', emptySaves: 'このブラウザには本編のセーブがまだありません。',
        transferUnavailable: 'OPFS と Web Locks に対応したブラウザの通常タブで開いてください。',
        transferBusy: '別のタブでプレイ中、またはセーブを操作中です。先に終了してからやり直してください。',
        invalidSave: '対応している本編のセーブではありません。', invalidZip: 'ZIP を読み込めません。暗号化していない標準 ZIP または .sav を選んでください。',
        badPath: '対応していない保存先が含まれています。', duplicateSave: '保存先が重複しています。', saveLimit: 'ファイル数または容量が上限を超えています。',
        savesChanged: 'セーブが変更されました。ファイルを選び直してください。', restoreFailed: '書き込みに失敗し、一部のセーブを復元できませんでした。バックアップを確認してください。',
        storageFull: '空き容量が不足しています。', transferFailed: 'セーブの操作ができません。サイトの保存権限を確認してください。',
        pageTitle: 'WHITE ALBUM2 本編', edition: '本編', versionLabel: 'ブラウザー版', language: 'ゲームの言語', saved: 'セーブデータはこのブラウザに保存されます',
        start: 'ゲームを始める', loading: '読み込み中…', checkAgain: 'データを再確認', preparing: '準備中…',
        busySaves: 'セーブデータの管理画面を閉じてから、ゲームを起動してください。',
        saveRecoveryError: '前回の取り込みが中断されました。このブラウザを Web Locks 対応版に更新し、復旧を再試行してください。',
        retry: 'もう一度起動', back: '起動設定に戻る', reload: '再読み込み', bootError: 'ランチャーを読み込めません。接続を確認してください。',
        touch: '画面の上端をタップするか、上端から下にスワイプするとメニューが開きます。ゲーム画面の2本指タップは右クリックです。',
        stage: 'ゲーム', canvas: 'ゲーム画面',
        portraitFullscreenHint: '画面の上端をタップし、「画面設定」で全画面に切り替えられます。', portraitMenuHint: '画面の上端をタップするとゲームメニューが開きます。',
        closeMenu: 'ゲームメニューを閉じる', menu: 'ゲームメニュー', secondary: '右クリック',
        enterFullscreen: '全画面', exitFullscreen: '全画面を終了', mute: '消音', muteBackground: 'バックグラウンドで消音',
        secureContext: 'HTTPS でゲームを開いてください。ローカルでの開発には localhost も使えます。',
        isolated: 'このページでクロスオリジン分離が有効になっていません。システムの WebView やアプリ内ブラウザをお使いの場合は、URL を Chrome で直接開いてください。ご自身で配信している場合は COOP/COEP レスポンスヘッダーを確認してください。',
        sharedMemory: 'このブラウザはゲームに必要な WebAssembly の共有メモリに対応していません。最新版の Chrome などで開いてください。',
        webgl: 'このブラウザは WebGL 2 に対応していません。',
        storage: 'このブラウザはセーブに必要な OPFS に対応していません。', openStorage: 'セーブ領域を開けません。サイトの保存権限と空き容量を確認してください。',
        manifestUrl: 'ゲームデータ一覧には HTTP または HTTPS の URL を指定してください。', catalogError: 'ゲームデータ一覧を読み込めません。',
        noPacks: '使用できるシナリオとフォントの組み合わせがありません。', runtimeError: 'ゲームの実行環境を読み込めません。',
        timeout: '準備がタイムアウトしました。接続を確認してもう一度お試しください。', audio: 'このブラウザは Web Audio に対応していません。', audioWorklet: 'このブラウザはゲームの音声に必要な AudioWorklet に対応していません。',
        manifestPhase: 'ゲームデータ一覧を確認中…', runtimePhase: '実行環境を読み込み中…', openingPhase: '起動パックを準備中…',
        openingError: '起動データの準備に失敗しました。確認済みのデータは再利用できます。',
        loadGame: 'ゲームを読み込み中…', entering: 'ゲームを起動中…', unknownFile: '不明なリソース番号です。',
        aborted: 'ゲームが中断されました。', exitCode: '終了コード', exited: 'ゲームを終了しました。'
    },
    'en-US': {
        manageSaves: 'Manage saves', closeSaves: 'Close save manager', importSaves: 'Import saves', chooseSaves: 'Choose files',
        importHint: 'Individual .sav files go in the main-story folder.', dropSaves: 'Drop .sav or ZIP files here',
        exportSaves: 'Export backup', downloadBackup: 'Download ZIP', exportHint: 'Download manual saves, quicksaves and unlocked progress in a ZIP.',
        reviewImport: 'Review import', cancelImport: 'Cancel', replaceImport: 'Replace and import', doImport: 'Import',
        saveSummary: 'Files to import: {count}. Existing files to replace: {overwrites}.', existingSave: 'Replace', newSave: 'New',
        checkingSaves: 'Checking files…', writingSaves: 'Writing saves…', packingSaves: 'Preparing backup…', retryDownload: 'Download again',
        importedSaves: 'Files imported: {count}.', exportedSaves: 'Backup ready. Files included: {count}.', emptySaves: 'This browser has no main-story saves yet.',
        transferUnavailable: 'Open a regular tab in a browser that supports OPFS and Web Locks to access your saves.',
        transferBusy: 'Another tab is playing or managing saves. Exit the game or close its save manager, then try again.',
        invalidSave: 'Choose a supported main-story save.', invalidZip: 'Cannot read this ZIP. Choose a standard, unencrypted ZIP or individual .sav files.',
        badPath: 'The archive includes an unsupported save path.', duplicateSave: 'Two files would write to the same save.', saveLimit: 'The selection exceeds the save import limit.',
        savesChanged: 'Your saves changed. Select the files again.', restoreFailed: 'The write failed and some original saves could not be restored. Check them against your backup.',
        storageFull: 'There is not enough free storage.', transferFailed: 'Cannot complete the transfer. Check site storage permissions and try again.',
        pageTitle: 'WHITE ALBUM2 · Main story', edition: 'Main story', versionLabel: 'Web version', language: 'Game language', saved: 'Progress is saved in this browser',
        start: 'Start game', loading: 'Loading…', checkAgain: 'Check files again', preparing: 'Preparing…',
        busySaves: 'Close the save manager before starting the game.',
        saveRecoveryError: 'A save import was interrupted. Update this browser to a version that supports Web Locks, then retry recovery.',
        retry: 'Try again', back: 'Back to launcher', reload: 'Reload', bootError: 'The launcher could not load. Check your connection and try again.',
        touch: 'Tap the top edge or swipe down from it to open the menu. Tap the game with two fingers to right-click.',
        stage: 'Game', canvas: 'Game display',
        portraitFullscreenHint: 'Tap the top edge, then choose Fullscreen under Display.', portraitMenuHint: 'Tap the top edge to open the game menu.',
        closeMenu: 'Close game menu', menu: 'Game menu', secondary: 'Right click',
        enterFullscreen: 'Fullscreen', exitFullscreen: 'Exit fullscreen', mute: 'Mute', muteBackground: 'Mute in background',
        secureContext: 'Open the game over HTTPS. For local development, localhost also works.',
        isolated: 'This page is not cross-origin isolated. If you are using a system WebView or an in-app browser, open the URL directly in Chrome. If you host the game yourself, check the COOP/COEP response headers.',
        sharedMemory: 'This browser lacks the WebAssembly shared memory the game needs. Open the URL in a current standalone browser such as Chrome.',
        webgl: 'This browser does not support WebGL 2.',
        storage: 'This browser lacks the OPFS storage required for saves.', openStorage: 'Cannot open save storage. Check site permissions and available space.',
        manifestUrl: 'Use an HTTP or HTTPS URL for the resource manifest.', catalogError: 'Could not read the game resource manifest.',
        noPacks: 'These files contain no supported script and font pair.', runtimeError: 'Could not load the game runtime.',
        timeout: 'Preparation timed out. Check your connection and try again.', audio: 'This browser does not support Web Audio.', audioWorklet: 'This browser lacks the AudioWorklet support required for game audio.',
        manifestPhase: 'Checking resource manifest…', runtimePhase: 'Loading the game runtime…', openingPhase: 'Preparing opening packs…',
        openingError: 'The opening files are incomplete. Retry to reuse the verified downloads.',
        loadGame: 'Loading game…', entering: 'Starting game…', unknownFile: 'Unknown resource index.',
        aborted: 'The game stopped.', exitCode: 'Game exit code', exited: 'Game closed.'
    },
    'uk-UA': {
        manageSaves: 'Керування збереженнями', closeSaves: 'Закрити вікно збережень', importSaves: 'Імпорт збережень', chooseSaves: 'Вибрати файли',
        importHint: 'Окремі файли .sav потраплять до теки основної гри.', dropSaves: 'Перетягніть сюди файли .sav або ZIP',
        exportSaves: 'Резервна копія', downloadBackup: 'Завантажити ZIP', exportHint: 'Завантажте звичайні й швидкі збереження та прогрес розблокування одним ZIP-файлом.',
        reviewImport: 'Підтвердження імпорту', cancelImport: 'Скасувати', replaceImport: 'Замінити й імпортувати', doImport: 'Імпортувати',
        saveSummary: 'Файлів для імпорту: {count}. Буде замінено: {overwrites}.', existingSave: 'Заміна', newSave: 'Новий',
        checkingSaves: 'Перевірка файлів…', writingSaves: 'Запис збережень…', packingSaves: 'Підготовка копії…', retryDownload: 'Завантажити ще раз',
        importedSaves: 'Імпортовано файлів: {count}.', exportedSaves: 'Копія готова. Файлів: {count}.', emptySaves: 'У цьому браузері ще немає збережень основної гри.',
        transferUnavailable: 'Відкрийте звичайну вкладку у браузері з підтримкою OPFS і Web Locks.',
        transferBusy: 'В іншій вкладці триває гра або робота зі збереженнями. Закрийте її та спробуйте ще раз.',
        invalidSave: 'Виберіть підтримуване збереження основної гри.', invalidZip: 'Не вдалося прочитати ZIP. Виберіть стандартний незашифрований ZIP або файли .sav.',
        badPath: 'В архіві є непідтримуваний шлях до збережень.', duplicateSave: 'Кілька файлів мають той самий шлях призначення.', saveLimit: 'Перевищено ліміт імпорту.',
        savesChanged: 'Збереження змінилися. Виберіть файли повторно.', restoreFailed: 'Помилка запису. Частину збережень не вдалося відновити. Перевірте резервну копію.',
        storageFull: 'Бракує вільного місця.', transferFailed: 'Не вдалося завершити операцію. Перевірте дозволи сайту на зберігання даних.',
        pageTitle: 'WHITE ALBUM2 · Основна гра', edition: 'Основна гра', versionLabel: 'Вебверсія', language: 'Мова гри', saved: 'Прогрес зберігається в цьому браузері',
        start: 'Почати гру', loading: 'Завантаження…', checkAgain: 'Перевірити файли', preparing: 'Підготовка…',
        busySaves: 'Закрийте вікно керування збереженнями, перш ніж запускати гру.',
        saveRecoveryError: 'Імпорт збережень перервано. Оновіть цей браузер до версії з підтримкою Web Locks і повторіть відновлення.',
        retry: 'Спробувати ще раз', back: 'До налаштувань запуску', reload: 'Оновити сторінку', bootError: 'Не вдалося завантажити сторінку запуску. Перевірте з’єднання.',
        touch: 'Торкніться верхнього краю або проведіть від нього вниз, щоб відкрити меню. Дотик двома пальцями в грі — правий клік.',
        stage: 'Гра', canvas: 'Екран гри',
        portraitFullscreenHint: 'Торкніться верхнього краю й виберіть «На весь екран» у меню «Екран».', portraitMenuHint: 'Торкніться верхнього краю, щоб відкрити меню гри.',
        closeMenu: 'Закрити меню гри', menu: 'Меню гри', secondary: 'Правий клік',
        enterFullscreen: 'На весь екран', exitFullscreen: 'Вийти з повноекранного режиму', mute: 'Вимкнути звук', muteBackground: 'Вимикати звук у фоні',
        secureContext: 'Відкрийте гру через HTTPS. Для локальної розробки також можна використовувати localhost.',
        isolated: 'Для цієї сторінки не ввімкнено міжджерельну ізоляцію. Якщо ви користуєтеся системним WebView або вбудованим браузером застосунку, відкрийте адресу безпосередньо в Chrome. Якщо ви самі розміщуєте гру, перевірте заголовки відповіді COOP/COEP.',
        sharedMemory: 'Цей браузер не підтримує спільну пам’ять WebAssembly, потрібну грі. Відкрийте адресу в актуальному окремому браузері, наприклад Chrome.',
        webgl: 'Цей браузер не підтримує WebGL 2.',
        storage: 'Цей браузер не підтримує сховище OPFS, потрібне для збережень.', openStorage: 'Не вдалося відкрити сховище. Перевірте дозволи сайту та вільне місце.',
        manifestUrl: 'Вкажіть HTTP або HTTPS адресу списку ресурсів.', catalogError: 'Не вдалося прочитати список ресурсів гри.',
        noPacks: 'Серед цих файлів немає сумісної пари сценарію та шрифту.', runtimeError: 'Не вдалося завантажити середовище гри.',
        timeout: 'Час підготовки вичерпано. Перевірте з’єднання та спробуйте ще раз.', audio: 'Цей браузер не підтримує Web Audio.', audioWorklet: 'Цей браузер не підтримує AudioWorklet, потрібний для звуку гри.',
        manifestPhase: 'Перевірка списку ресурсів…', runtimePhase: 'Завантаження середовища гри…', openingPhase: 'Підготовка початкових пакетів…',
        openingError: 'Початкові файли ще не готові. Повторіть спробу, перевірені файли буде використано знову.',
        loadGame: 'Завантаження гри…', entering: 'Запуск гри…', unknownFile: 'Невідомий номер ресурсу.',
        aborted: 'Гру перервано.', exitCode: 'Код завершення гри', exited: 'Гру закрито.'
    }
};

export function savedLanguage(available = Object.keys(languageNames)) {
    try {
        const saved = localStorage.getItem('wa2-language');
        if (available.includes(saved)) return saved;
    } catch { /* Site preferences are optional. */ }
    // Browser preferences are ordered. A regional or script variant can use
    // the available translation for that language (e.g. zh-Hant or en-GB).
    const browser = globalThis.navigator;
    for (const preference of [...(browser?.languages ?? []), browser?.language]) {
        if (!preference) continue;
        let locale;
        try { locale = new Intl.Locale(preference); } catch { continue; }
        const match = available.find(tag => tag === locale.baseName) ??
            available.find(tag => tag.split('-')[0] === locale.language);
        if (match) return match;
    }
    return available.includes('zh-CN') ? 'zh-CN' : available[0];
}

export function setPageLanguage(tag) {
    const text = launcherText[tag];
    document.documentElement.lang = tag;
    document.title = text.pageTitle;
    for (const node of document.querySelectorAll('[data-text]')) node.textContent = text[node.dataset.text];
    for (const node of document.querySelectorAll('[data-label]')) node.setAttribute('aria-label', text[node.dataset.label]);
    for (const node of document.querySelectorAll('[data-title]')) node.title = text[node.dataset.title];
    return text;
}
