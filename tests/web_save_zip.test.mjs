import assert from 'node:assert/strict';
import test from 'node:test';
import { maxSaveSize, packSaves, zipMembers } from '../platform/web/save-zip.mjs';

const name = 'Documents/Leaf/WHITE ALBUM2/save_Q.sav';
const payload = Uint8Array.of(3,1,4,1,5,9);

async function fixture() {
    const zip = packSaves([{path:name, bytes:payload}]);
    const bytes = new Uint8Array(await zip.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const eocd = bytes.length - 22, central = view.getUint32(eocd + 16, true);
    const data = 30 + view.getUint16(26,true) + view.getUint16(28,true);
    return {bytes, view, eocd, central, data};
}

test('the ZIP reader checks member bytes and local metadata before returning a save', async () => {
    const {bytes} = await fixture();
    const [member] = await zipMembers(new Blob([bytes]));
    assert.equal(member.name, name);
    assert.deepEqual(await member.read(), payload);
    for (const damage of ['CRC','local name','oversized length','out-of-bounds local header']) {
        const {bytes,view,central,data} = await fixture();
        if (damage === 'CRC') bytes[data] ^= 1;
        if (damage === 'local name') bytes[30] ^= 1;
        if (damage === 'oversized length') view.setUint32(central + 24, maxSaveSize + 1, true);
        if (damage === 'out-of-bounds local header') view.setUint32(central + 42, central, true);
        const [entry] = await zipMembers(new Blob([bytes]));
        await assert.rejects(entry.read(), error => ['unsupported-zip','save-limit'].includes(error.code), damage);
    }
});

test('invalid or unsupported ZIP directories fail before reading members', async () => {
    for (const damage of ['incomplete EOCD','central size','conflicting counts','encryption','unknown compression','non-regular entry']) {
        const {bytes,view,central,eocd} = await fixture();
        if (damage === 'central size') view.setUint32(eocd + 12, bytes.length, true);
        if (damage === 'conflicting counts') view.setUint16(eocd + 8, 0, true);
        if (damage === 'encryption') view.setUint16(central + 8, 1, true);
        if (damage === 'unknown compression') view.setUint16(central + 10, 23, true);
        if (damage === 'non-regular entry') view.setUint32(central + 38, 0xa0000000, true);
        const input = new Blob([damage === 'incomplete EOCD' ? bytes.subarray(0,-1) : bytes]);
        await assert.rejects(zipMembers(input), {code:'unsupported-zip'}, damage);
    }
});
