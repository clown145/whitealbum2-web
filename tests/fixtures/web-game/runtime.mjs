// Browser smoke fixture. This module does not load game code or resources.
export default async function(options) {
    window.fixture = options;
    const ui = options.wa2Widgets;
    ui.connect((...args) => {
        window.lastCommand = args[3];
        if (args[2] === 0x10) ui.messageBox(4, {title:'退出确认',text:'结束游戏？'});
    }, async result => {
        if (result === 6) {
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle('fixture-save',{create:true});
            const file = await handle.createWritable();
            await file.write('save-closed');
            await file.close();
            options.onExit(0);
        }
    });
    ui.parent(1);
    const item = (text, id, children = []) => ({text, id, state:0, type:0, children});
    ui.menu(1, [item('画面设置(&V)', 0, [item('Fixture command', 41)]),
        item('环境设置(&E)', 1, [item('Fixture command', 42)]),
        item('系统(&S)', 2, [item('Fixture command', 43), item('结束', 40001)]),
        item('帮助(&H)', 3, [item('版本信息', 40025), item('运行环境', 40026), item('Leaf公式HP', 40027)])]);
    options.wa2HostEvent('frame','1');
}
