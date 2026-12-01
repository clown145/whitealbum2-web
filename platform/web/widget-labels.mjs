const widgetText = {
    'zh-CN': {
        menu: '游戏菜单', close: '关闭', homepage: '打开 Leaf 官方网站',
        fitWindow: '适应窗口（最大化）', slider: '滑块', field: '输入框',
        answers: ['', '确定', '取消', '中止', '重试', '忽略', '是', '否'],
        enterFailed: '无法进入全屏，可在游戏菜单中重新选择。', exitFailed: '无法退出全屏，请按 Esc。',
        fullscreenUnavailable: '此浏览器暂不支持全屏显示。',
        gestureRequired: '请在游戏菜单中选择全屏，以允许浏览器进入全屏模式。',
    },
    'ja-JP': {
        menu: 'ゲームメニュー', close: '閉じる', homepage: 'Leaf 公式サイトを開く',
        fitWindow: 'ウィンドウに合わせる（最大）', slider: 'スライダー', field: '入力欄',
        answers: ['', 'OK', 'キャンセル', '中止', '再試行', '無視', 'はい', 'いいえ'],
        enterFailed: '全画面表示に切り替えられませんでした。ゲームメニューからもう一度お試しください。',
        exitFailed: '全画面表示を終了できませんでした。Esc キーを押してください。',
        fullscreenUnavailable: 'このブラウザーは全画面表示に対応していません。',
        gestureRequired: '全画面表示にするには、ゲームメニューから「フルスクリーン」を選んでください。',
    },
    'en-US': {
        menu: 'Game menu', close: 'Close', homepage: 'Visit the official Leaf website',
        fitWindow: 'Fit window (maximum)', slider: 'Slider', field: 'Input field',
        answers: ['', 'OK', 'Cancel', 'Abort', 'Retry', 'Ignore', 'Yes', 'No'],
        enterFailed: 'Could not enter fullscreen. Try again from the game menu.', exitFailed: 'Press Esc to exit fullscreen.',
        fullscreenUnavailable: 'This browser does not support fullscreen.',
        gestureRequired: 'Select Fullscreen in the game menu to allow the browser to enter fullscreen.',
    },
    'uk-UA': {
        menu: 'Меню гри', close: 'Закрити', homepage: 'Відкрити офіційний сайт Leaf',
        fitWindow: 'За розміром вікна (максимум)', slider: 'Повзунок', field: 'Поле введення',
        answers: ['', 'OK', 'Скасувати', 'Перервати', 'Повторити', 'Ігнорувати', 'Так', 'Ні'],
        enterFailed: 'Не вдалося перейти в повноекранний режим. Спробуйте ще раз у меню гри.',
        exitFailed: 'Щоб вийти з повноекранного режиму, натисніть Esc.',
        fullscreenUnavailable: 'Цей браузер не підтримує повноекранний режим.',
        gestureRequired: 'Виберіть «На весь екран» у меню гри, щоб дозволити браузеру перейти в цей режим.',
    },
};

export function widgetStrings(language) {
    return Object.hasOwn(widgetText, language) ? widgetText[language] : widgetText['zh-CN'];
}

// Main's MENU/DIALOG templates have a single language variant. Translate
// recognized captions at presentation time, after the game has supplied the
// current menu. Arbitrary game text, filenames and editable values pass through.
const column = new Map([['ja-JP', 0], ['en-US', 1], ['uk-UA', 2]]);
const captions = new Map([
    ['画面设置', ['画面設定', 'Display', 'Екран']],
    ['全屏模式', ['フルスクリーン', 'Fullscreen', 'На весь екран']],
    ['窗口模式', ['ウィンドウモード', 'Windowed mode', 'Віконний режим']],
    ['END_隐藏', ['END_非表示', 'END_hidden', 'END_приховано']],
    ['1280x720（推荐）', ['1280 × 720（推奨）', '1280 × 720 (recommended)', '1280 × 720 (рекомендовано)']],
    ['环境设置', ['環境設定', 'Preferences', 'Налаштування']],
    ['音声管理', ['音量設定', 'Volume settings', 'Гучність']],
    ['翻页时停止音声', ['ページ送り時の音声', 'Voice on page advance', 'Озвучення при гортанні']],
    ['停止', ['停止する', 'Stop', 'Зупиняти']],
    ['不停止', ['停止しない', 'Keep playing', 'Продовжувати']],
    ['H场景语音', ['Hシーンの音声', 'Voices in adult scenes', 'Озвучення інтимних сцен']],
    ['全部播放', ['すべて再生', 'Play all voices', 'Усі голоси']],
    ['仅播放女性角色语音', ['女性の音声のみ', 'Female voices only', 'Лише жіночі голоси']],
    ['文本窗口设置', ['メッセージウィンドウ設定', 'Message window', 'Вікно тексту']],
    ['画面特效速度', ['画面効果の速度', 'Visual effect speed', 'Швидкість ефектів']],
    ['瞬间显示', ['瞬時に表示', 'Instant', 'Миттєво']],
    ['普通显示', ['通常表示', 'Normal', 'Звичайна']],
    ['文章显示速度', ['文章の表示速度', 'Text speed', 'Швидкість тексту']],
    ['瞬时', ['瞬時', 'Instant', 'Миттєво']],
    ['高速', ['高速', 'Fast', 'Швидко']],
    ['普通', ['標準', 'Normal', 'Звичайно']],
    ['平滑', ['滑らか', 'Smooth', 'Плавно']],
    ['文本快进', ['スキップ対象', 'Skip text', 'Пропуск тексту']],
    ['全部', ['すべて', 'All text', 'Увесь текст']],
    ['既读', ['既読のみ', 'Read text only', 'Лише прочитаний']],
    ['显示确认窗口', ['確認ダイアログの表示', 'Show confirmations', 'Показувати підтвердження']],
    ['是', ['はい', 'Yes', 'Так']],
    ['否', ['いいえ', 'No', 'Ні']],
    ['鼠标右键功能', ['右クリックの動作', 'Right-click action', 'Дія правої кнопки миші']],
    ['隐藏窗口', ['ウィンドウを隠す', 'Hide message window', 'Приховати вікно тексту']],
    ['进入设置画面', ['設定を開く', 'Open settings', 'Відкрити налаштування']],
    ['进入存档画面', ['セーブ画面を開く', 'Open save menu', 'Відкрити збереження']],
    ['动画设置', ['ムービー設定', 'Movie quality', 'Якість відео']],
    ['低画质', ['低画質', 'Low', 'Низька']],
    ['高画质', ['高画質', 'High', 'Висока']],
    ['D3D设置（需重启）', ['D3D設定（要再起動）', 'D3D settings (restart required)', 'Параметри D3D (після перезапуску)']],
    ['垂直同步', ['垂直同期', 'Vertical sync', 'Вертикальна синхронізація']],
    ['同步（固定速度、GPU负载低）', ['有効（速度固定・低負荷）', 'On (fixed speed, lower GPU load)', 'Увімк. (стала швидкість, менше навантаження)']],
    ['不同步（Skip速度快但GPU负载高）', ['無効（スキップ高速・高負荷）', 'Off (faster skipping, higher GPU load)', 'Вимк. (швидший пропуск, більше навантаження)']],
    ['纹理插值', ['テクスチャ補間', 'Texture filtering', 'Фільтрація текстур']],
    ['仅线性插值（轻）', ['線形補間のみ（軽い）', 'Linear only (faster)', 'Лише лінійна (швидше)']],
    ['最高品质（重）', ['最高品質（重い）', 'Highest quality (slower)', 'Найвища якість (повільніше)']],
    ['渲染目标', ['レンダーターゲット', 'Render target', 'Ціль рендерингу']],
    ['渲染（通常）', ['使用する（標準）', 'Use (normal)', 'Увімк. (звичайний режим)']],
    ['不渲染（简易模式）', ['使用しない（簡易）', 'Disable (simple mode)', 'Вимк. (спрощений режим)']],
    ['系统', ['システム', 'System', 'Система']],
    ['返回标题画面', ['タイトルに戻る', 'Return to title', 'На титульний екран']],
    ['结束', ['終了', 'Exit', 'Вихід']],
    ['结束游戏', ['ゲームの終了', 'Quit game', 'Вихід із гри']],
    ['确定要结束游戏吗？', ['ゲームを終了しますか？', 'Quit the game?', 'Вийти з гри?']],
    ['帮助', ['ヘルプ', 'Help', 'Довідка']],
    ['版本信息', ['バージョン情報', 'About', 'Про гру']],
    ['运行环境', ['動作環境', 'System information', 'Відомості про систему']],
    ['Leaf公式HP', ['Leaf 公式サイト', 'Leaf website', 'Сайт Leaf']],
    ['音声文件载入情况', ['音声ファイルの読み込み状況', 'Audio file loading', 'Завантаження аудіофайлів']],
    ['环境信息', ['環境情報', 'System information', 'Відомості про систему']],
    ['窗口管理', ['ウィンドウ設定', 'Window settings', 'Параметри вікна']],
    ['简体中文版ver1.00', ['簡体字中国語版 ver.1.00', 'Simplified Chinese edition v1.00', 'Китайське видання (спрощене письмо) v1.00']],
    ['WHITE ALBUM2 -终章- ver1.01', ['WHITE ALBUM2 -終章- ver1.01', 'WHITE ALBUM2 -closing chapter- v1.01', 'WHITE ALBUM2 -closing chapter- v1.01']],
    ['取消', ['キャンセル', 'Cancel', 'Скасувати']],
    ['window显示', ['ウィンドウ表示', 'Show window', 'Показати вікно']],
    ['普通窗口的透明度', ['通常窓の透明度', 'Window transparency', 'Прозорість вікна']],
    ['视觉图标的透明度', ['ビジュアルアイコンの透明度', 'Visual icon transparency', 'Прозорість значків']],
    ['小说背景的透明度', ['ノベル背景の透明度', 'Novel backdrop transparency', 'Прозорість тла новели']],
    ['指令图标的透明度', ['コマンドの透明度', 'Command transparency', 'Прозорість команд']],
    ['D3D环境设置', ['D3D環境設定', 'D3D configuration', 'Конфігурація D3D']],
    ['启动', ['起動', 'Start', 'Запуск']],
    ['当前PC环境', ['現在のPC環境', 'System information', 'Відомості про систему']],
    ['全屏模式启动', ['フルスクリーンで起動', 'Start in fullscreen', 'Запуск на весь екран']],
    ['窗口模式启动', ['ウィンドウモードで起動', 'Start in a window', 'Запуск у вікні']],
    ['默认设置', ['初期設定', 'Defaults', 'Типові параметри']],
    ['战斗时使用低规格图像（高速、内存占用低、低画质）', ['戦闘時は軽量画像を使う（高速・省メモリ・低画質）', 'Low-detail battle graphics (faster, less memory)', 'Спрощена графіка бою (швидше, менше пам’яті)']],
    ['使用Mipmap纹理映射（内存占用高、高画质）', ['ミップマップを使う（高画質・メモリ消費大）', 'Mipmaps (higher quality, more memory)', 'MIP-текстури (вища якість, більше пам’яті)']],
    ['全屏时、16BIT（高速、低画质）', ['全画面は16ビット（高速・低画質）', '16-bit fullscreen (faster, lower quality)', '16 біт на весь екран (нижча якість)']],
    ['不移动Texel中心（仅画面崩坏时检测）', ['テクセル中心をずらさない（表示が乱れる場合のみ）', 'Keep texel centers fixed (for display errors)', 'Фіксувати центри текселів (при збоях зображення)']],
    ['下次启动时不显示此窗口（仅限debug模式）', ['次回から表示しない（デバッグ時のみ）', 'Hide this window on startup (debug only)', 'Приховати при запуску (лише для налагодження)']],
    ['使用RADEON 8500～9200（仅限画面崩坏时）', ['RADEON 8500～9200を使用（表示が乱れる場合のみ）', 'RADEON 8500–9200 (for display errors)', 'RADEON 8500–9200 (при збоях зображення)']],
]);

export function widgetCaption(source, language) {
    const index = column.get(language);
    if (index === undefined) return source;
    const [caption, ...shortcuts] = source.split('\t');
    const key = caption.trim().replace(/[（(]&?[a-z][)）]$/i, '').trimEnd();
    const translated = captions.get(key);
    return translated ? [translated[index], ...shortcuts].join('\t') : source;
}
