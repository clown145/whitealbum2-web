const byId = id => document.getElementById(id);
const pageSize = 32;
const number = new Intl.NumberFormat('zh-CN');
let worker, busy = false, nextId = 0, currentPath = '', count = 0, start = 0;
let mediaSize = 0, sessionLive = false;
let lastStats = { networkRequests: 0, networkBytes: 0 };
const pending = new Map();

function getWorker() {
    if (worker) return worker;
    worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
        const call = pending.get(data.id);
        if (!call) return;
        pending.delete(data.id);
        if (data.ok) call.resolve(data.result);
        else call.reject(new Error(data.error));
    };
    worker.onerror = worker.onmessageerror = event => {
        worker.terminate();
        worker = null;
        for (const call of pending.values()) call.reject(new Error(event.message || '无法连接读取组件。'));
        pending.clear();
        byId('archive').hidden = true;
        byId('directory').hidden = true;
        byId('media').hidden = true;
        byId('network-stats').hidden = true;
        sessionLive = false;
    };
    return worker;
}

function request(op, args = {}) {
    const target = getWorker();
    const id = ++nextId;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        target.postMessage({ id, op, ...args });
    });
}

function setButtons() {
    byId('source-fields').disabled = busy;
    byId('archive-fields').disabled = busy;
    byId('previous').disabled = busy || start === 0;
    byId('next').disabled = busy || start + pageSize >= count;
    byId('head-bytes').disabled = busy;
    byId('tail-bytes').disabled = busy;
    for (const button of byId('rows').querySelectorAll('button')) button.disabled = busy;
}

function status(text, error = false) {
    byId('status').textContent = text;
    byId('status').dataset.error = String(error);
}

async function refreshStats() {
    const stats = await request('stats');
    const calls = stats.networkRequests - lastStats.networkRequests;
    const downloaded = stats.networkBytes - lastStats.networkBytes;
    lastStats = stats;
    byId('network-stats').textContent = '本次新增 ' + number.format(downloaded) + ' 字节 / ' +
        number.format(calls) + ' 次请求。此清单累计下载 ' + number.format(stats.networkBytes) +
        ' 字节 / ' + number.format(stats.networkRequests) + ' 次有效 PAK 分片请求。';
    byId('network-stats').hidden = false;
}

async function withStatus(text, work) {
    if (busy) return;
    busy = true;
    setButtons();
    status(text);
    try {
        await work();
        if (sessionLive) await refreshStats();
    } catch (error) {
        status(error.message || String(error), true);
    } finally {
        busy = false;
        setButtons();
    }
}

async function showMediaBytes(tail) {
    const length = Math.min(65536, mediaSize);
    const offset = tail ? mediaSize - length : 0;
    byId('result').hidden = true;
    const data = await request('readRange', { offset, length });
    byId('member-result').textContent = currentPath + ' · 偏移 ' + number.format(data.offset) +
        ' · ' + number.format(data.bytes) + ' 字节';
    byId('digest').textContent = data.sha256;
    byId('result').hidden = false;
    status('已读取影片数据区间。');
}

async function showMember(member) {
    byId('result').hidden = true;
    const data = await request('read', { index: member.index });
    byId('member-result').textContent = member.name + ' · ' + number.format(data.bytes) + ' 字节';
    byId('digest').textContent = data.sha256;
    byId('result').hidden = false;
    status('读取完成：' + member.name);
}

async function showPage(offset) {
    const page = await request('list', { start: offset, limit: pageSize });
    start = offset;
    count = page.count;
    const rows = document.createDocumentFragment();
    for (const member of page.members) {
        const row = document.createElement('tr');
        for (const value of [member.name, number.format(member.storedSize), member.compressed ? 'LZSS' : '原始']) {
            const cell = document.createElement('td');
            cell.textContent = value;
            row.append(cell);
        }
        const cell = document.createElement('td');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '读取';
        button.setAttribute('aria-label', '读取 ' + member.name);
        button.onclick = () => withStatus('正在读取 ' + member.name + '…', () => showMember(member));
        cell.append(button);
        row.append(cell);
        rows.append(row);
    }
    byId('rows').replaceChildren(rows);
    byId('directory-name').textContent = currentPath;
    byId('range').textContent = count
        ? number.format(offset + 1) + '–' + number.format(offset + page.members.length) + ' / ' + number.format(count)
        : '0 个成员';
    byId('directory').hidden = false;
    status('目录包含 ' + number.format(count) + ' 个成员。');
}

async function openArchive() {
    byId('directory').hidden = true;
    byId('media').hidden = true;
    byId('result').hidden = true;
    const data = await request('open', { path: byId('archive-path').value });
    currentPath = data.path;
    if (data.kind === 'media') {
        mediaSize = data.size;
        byId('media-title').textContent = currentPath;
        byId('media-size').textContent = '直装影片 · ' + number.format(mediaSize) + ' 字节';
        byId('media').hidden = false;
        status('已识别影片文件，可选择读取头部或尾部。');
        return;
    }
    await showPage(0);
}

async function loadManifest() {
    byId('archive').hidden = true;
    byId('directory').hidden = true;
    byId('media').hidden = true;
    byId('result').hidden = true;
    byId('network-stats').hidden = true;
    sessionLive = false;
    const manifestUrl = new URL(byId('manifest').value.trim(), document.baseURI).href;
    const { files } = await request('init', { manifestUrl });
    sessionLive = true;
    lastStats = { networkRequests: 0, networkBytes: 0 };
    const choices = document.createDocumentFragment();
    for (const file of files) {
        const option = document.createElement('option');
        option.textContent = file.path + ' · ' + number.format(file.size) + ' 字节';
        option.value = file.path;
        choices.append(option);
    }
    byId('archive-path').replaceChildren(choices);
    byId('archive').hidden = !files.length;
    if (!files.length) {
        status('清单中没有资源包。');
        return;
    }
    const byPath = new Map(files.map(file => [file.path.toLowerCase(), file.path]));
    for (const name of ['fon.pak', 'ic/script.pak', 'script.pak', 'fnt.pak']) {
        if (byPath.has(name)) {
            byId('archive-path').value = byPath.get(name);
            break;
        }
    }
    status('正在识别资源包…');
    await openArchive();
}

byId('source').onsubmit = event => {
    event.preventDefault();
    withStatus('正在加载资源清单…', loadManifest);
};
byId('archive').onsubmit = event => {
    event.preventDefault();
    withStatus('正在识别资源包…', openArchive);
};
byId('previous').onclick = () => withStatus('正在读取目录…', () => showPage(Math.max(0, start - pageSize)));
byId('next').onclick = () => withStatus('正在读取目录…', () => showPage(start + pageSize));
byId('head-bytes').onclick = () => withStatus('正在读取影片头部…', () => showMediaBytes(false));
byId('tail-bytes').onclick = () => withStatus('正在读取影片尾部…', () => showMediaBytes(true));
const suppliedManifest = new URL(document.location.href).searchParams.get('manifest');
if (suppliedManifest) {
    byId('manifest').value = suppliedManifest;
    withStatus('正在加载资源清单…', loadManifest);
}
