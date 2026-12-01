import assert from 'node:assert/strict';
import test from 'node:test';
import { savedLanguage } from '../hosts/web-game/launcher-text.mjs';
import { availableGameLanguages, gameLanguageManifest } from '../platform/web/game-language.mjs';

function manifest(...names) {
    return { version: 1, files: names.map(path => ({ path, size: 1024, etag: '"test"' })) };
}

test('saved language, ordered browser locales and fallback only choose available packs', t => {
    let preference = null;
    const browser = { languages: ['fr-FR', 'ja'], language: 'zh-TW' };
    const storage = { getItem(key) {
        assert.equal(key, 'wa2-language');
        return preference;
    } };
    for (const [name, value] of Object.entries({ navigator: browser, localStorage: storage })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, name, previous);
            else delete globalThis[name];
        });
    }

    const installed = ['zh-CN', 'ja-JP'];
    assert.equal(savedLanguage(installed), 'ja-JP');
    preference = 'zh-CN';
    assert.equal(savedLanguage(installed), 'zh-CN');
    preference = 'en-US';
    assert.equal(savedLanguage(installed), 'ja-JP');
    browser.languages = ['zh-Hant-HK', 'ja-JP'];
    assert.equal(savedLanguage(installed), 'zh-CN');
    browser.languages = ['invalid language', 'en-GB'];
    assert.equal(savedLanguage(['uk-UA', 'en-US']), 'en-US');
    preference = null;
    assert.equal(savedLanguage(['uk-UA', 'en-US']), 'en-US');
    browser.languages = [];
    assert.equal(savedLanguage(installed), 'zh-CN');
    browser.language = 'ja-JP';
    assert.equal(savedLanguage(installed), 'ja-JP');
    browser.language = 'de';
    assert.equal(savedLanguage(['ja-JP', 'zh-CN']), 'zh-CN');
    assert.equal(savedLanguage(['uk-UA', 'ja-JP']), 'uk-UA');
    storage.getItem = () => { throw new Error('Storage is blocked'); };
    browser.language = 'ja';
    assert.equal(savedLanguage(installed), 'ja-JP');
});

test('only languages with their required Main resources are selectable', () => {
    const base = ['GRP.PAK', 'ck-gal.pak', 'fon.pak', 'SCRIPT.PAK', 'fnt.pak'];
    assert.deepEqual(availableGameLanguages(manifest(...base)), ['zh-CN', 'ja-JP']);
    assert.deepEqual(availableGameLanguages(manifest('grp.pak', 'IC/script.pak', 'fnt.pak')), []);
    assert.deepEqual(availableGameLanguages(manifest('script.pak', 'fnt.pak')), []);
    assert.deepEqual(availableGameLanguages(manifest(...base, 'en.pak')), ['zh-CN', 'ja-JP', 'en-US']);
    assert.deepEqual(availableGameLanguages(manifest(...base, 'ua.pak')), ['zh-CN', 'ja-JP']);
    assert.deepEqual(availableGameLanguages(manifest(...base, 'ua.pak', 'font_ua.pak')), ['zh-CN', 'ja-JP', 'uk-UA']);
    assert.deepEqual(availableGameLanguages(manifest(...base, 'en.pak', 'ua.pak', 'font_ua.pak')),
        ['zh-CN', 'ja-JP', 'en-US', 'uk-UA']);
    const empty = manifest('grp.pak', 'script.pak', 'fnt.pak');
    empty.files[1].size = 0;
    assert.deepEqual(availableGameLanguages(empty), []);
    assert.throws(() => gameLanguageManifest(manifest(...base), 'en-US'), /en-US/);
});

test('known Chinese graphics are mounted only in Chinese, retaining original packs and other loose images', () => {
    // Same title texture from the local SHA-256 origin, the Hub and R2.
    for (const etag of [
        '"bd4fb4fcdc7283879d50736419219130d950a7bbc0646b359202a3f184f4cf38"',
        '"d5a1e025d05ef8cba81b88eb2659220dc7ca293ada732215fc89603f23480060"',
        '"fb51b5e2bc358c7c979f2bfb4c7dacb4"',
    ]) {
        const source = manifest('grp.pak', 'IC/grp.pak', 'script.pak', 'fnt.pak', 'ck-gal.pak', 'fon.pak', 'en.pak');
        const originalFiles = [...source.files];
        const title = { path: 'GRP/T0100.TGA', size: 1638444, etag };
        const mod = { path: 'grp/sys_03100.tga', size: 10, etag: '"custom"' };
        const icTitle = { ...title, path: 'IC/grp/T0100.tga' };
        const other = { ...mod, path: 'IC/grp/sys_03100.tga' };
        source.files.push(title, mod, icTitle, other);
        assert.equal(gameLanguageManifest(source, 'zh-CN'), source);
        for (const language of ['ja-JP', 'en-US']) {
            assert.deepEqual(gameLanguageManifest(source, language).files, [...originalFiles, mod, other]);
        }
        assert.deepEqual(source.files, [...originalFiles, title, mod, icTitle, other]);
        const sameNameMod = { ...title, etag: '"replacement"' };
        source.files.splice(source.files.indexOf(title), 1, sameNameMod);
        assert.ok(gameLanguageManifest(source, 'ja-JP').files.includes(sameNameMod));
    }
});
