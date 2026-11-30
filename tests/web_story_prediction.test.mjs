import assert from 'node:assert/strict';
import test from 'node:test';
import { predictStory } from '../platform/web/story-prediction.mjs';

const integer = n => [5, 3, n];
const variable = n => [1, n];
const text = n => [3, n];
const op = n => [6, n];
const call = (index, ...args) => [...args.flatMap(arg => typeof arg === 'number' ? integer(arg) : arg), 4, index, ...op(30)];
const message = () => call(131, text(0), 1, 1);
const voice = (line, speaker = 12) => call(138, speaker, 256, 0, 0, line);

function program(...instructions) {
    const words = [0x5243534c, 20, 1, 0, 20, ...instructions.flat()];
    const bytes = Buffer.alloc(words.length * 4);
    words.forEach((word, n) => bytes.writeUInt32LE(word >>> 0, n * 4));
    return bytes;
}
const predict = (bytes, state) => predictStory({ bytes, offset: 20, ...state });

test('exact voice identity on multiple channels and ten-message upper bound', () => {
    const body = [call(137, 0, 34)];
    for (let i = 0; i < 14; i++) body.push(i % 2 ? call(139, 9, 23, 0, 200, i, 2) : voice(i), message());
    const bytes = program(...body);
    const hits = predict(bytes);
    assert.equal(hits.length, 10);
    assert.deepEqual(hits[0], { kind: 'voice', group: 'voice', name: '0034_0000_12.ogg', channel: 0, line: 1, offset: 120 });
    assert.equal(hits[1].name, '0023_0001_09.ogg');
    assert.equal(hits[1].channel, 2);
    assert.deepEqual(hits.map(h => h.line), Array.from({ length: 10 }, (_, i) => i + 1));
    assert.deepEqual(predict(bytes, { maxLines: 5 }), hits.slice(0, 5));
    assert.deepEqual(predict(bytes, { maxLines: 100 }), hits);
});

test('silent dialogue counts toward horizon and independently known resources survive dynamic operands', () => {
    const bytes = program(message(), voice(1), message(), call(164, 442, variable(0)), message(), voice(2));
    const state = { voiceChapter: 1070, voiceOffset: 4, maxLines: 3 };
    assert.deepEqual(predict(bytes, state).map(h => [h.line, h.name ?? h.id]), [[2, '1070_0005_12.ogg'], [3, 442]]);
});

test('speaker, voice override and offset retain only verified state', () => {
    const bytes = program(call(137, 0, -1), call(215, 3), voice(1, -1),
        call(144, text(0)), voice(2, -1), call(223, text(1), 4), voice(3, -1),
        call(137, 0, variable(1)), call(139, 3, 123, 0, 256, 10, 1),
        call(215, 0), call(139, 3, 123, 0, 256, 10, 1));
    const hits = predict(bytes, { voiceChapter: 23, voiceOffset: 6, speaker: 8 });
    assert.deepEqual(hits.map(h => h.name), ['0023_0010_08.ogg', '0023_0012_04.ogg', '0123_0010_03.ogg']);
    assert.deepEqual(predict(program(voice(2)), { scene: '1001' }), []);
    assert.deepEqual(predict(program(voice(2)), { voiceChapter: 3, voiceOffset: null }), []);
    assert.deepEqual(predict(program(voice(2, -1)), { voiceChapter: 3, voiceOffset: 0, speaker: null }), []);
    assert.deepEqual(predict(program(call(139, 3, 123, 0, 256, -5, 1)), { voiceOffset: 1 }), []);
});

test('background, transition mask, event image, expression-composed character and music/effect channel', () => {
    const background = (cmd, n, variant = 2) => call(cmd, 128, n, variant, 60, 0, 0, 0, 1280, 720);
    const bytes = program(call(170, 1), background(146, 32), background(148, 321), background(149, 2),
        call(155, 12, [...integer(105), ...integer(1000), ...op(16)], 0, 0, 256, 128),
        call(158, 3, -2, 1, 255), call(232, 15, -2, 0, 255, 30), call(165, 2, 8765, 0, 0, 256, 1),
        call(165, 2, 0, 0, 0, 256, 2), call(164, 1, 256));
    const hits = predict(bytes);
    assert.deepEqual(hits.filter(h => h.name).map(h => [h.group, h.name]), [
        ['bak', 'B003221.tga'], ['grp', 'f0000.bmp'], ['grp', 'v003212.tga'], ['grp', 'f0000.bmp'],
        ['grp', 'h000022.tga'], ['grp', 'f0000.bmp'], ['char', 'chi001105.tga'],
    ]);
    assert.deepEqual(hits.filter(h => !h.name).map(h => [h.group, h.id, h.loop, h.channel]), [
        ['bgm',3,false,undefined], ['bgm',15,true,undefined], ['se',8765,undefined,2], ['se',1,undefined,undefined],
    ]);
    assert.deepEqual(predict(program(call(146, 0, 32, 0, 60, 0, 0, 0, 1280, 720))), []);
    assert.deepEqual(predict(program(call(146, 0, -2, 0, 60, 0, 0, 0, 1280, 720)), { timeMode: 0 }), []);
    assert.deepEqual(predict(program(call(155, 12, variable(1), 0, 0, 256, 128))), []);
});

test('flow transfers, unknown handlers and side effects halt before unrelated assets', () => {
    for (const barrier of [[0,1], [0,2,32,40], [0,3,32], [0,5,100,100,100,100], [0,7,0,48],
        [0,12,20], [0,13], [0,16], call(0, text(0), 0), call(1, text(0), 0), call(2, 1), call(197),
        call(208, 1,2,3,4), call(209, 1), call(100), op(0)]) {
        assert.deepEqual(predict(program(call(164, 7, 256), barrier, call(164, 9, 256))).map(h => h.id), [7]);
    }
    const bytes = program(...Array.from({ length: 2100 }, () => [0,0]), call(164, 2, 256));
    assert.deepEqual(predict(bytes), []);
    const largeStack = program(...Array.from({ length: 256 }, () => integer(0)), call(164, 9, 256));
    assert.deepEqual(predict(largeStack), []);
    const manyAssets = program(...Array.from({ length: 100 }, () => call(164, 2, 256)));
    assert.equal(predict(manyAssets).length, 64);
});

test('suspended command verifies the VM next PC and begins with the following instruction', () => {
    const bytes = program(call(193, text(0), 201), call(164, 410, 256));
    const next = 20 + (2 + 3 + 2) * 4;
    assert.deepEqual(predict(bytes, { offset: next, continuation: true, command: 193 }).map(h => h.id), [410]);
    assert.deepEqual(predict(bytes, { offset: next, continuation: true, command: 194 }), []);
    const halted = program(call(197), call(164, 410, 256));
    assert.deepEqual(predict(halted, { offset: 28, continuation: true, command: 197 }), []);
    const midArgs = program(call(137, 0, 34), voice(42));
    assert.deepEqual(predict(midArgs, { offset: 20 + 8 }), []);
    assert.deepEqual(predict(midArgs, { offset: 20 + 12 }).map(h => h.name), ['0034_0042_12.ogg']);
});

test('rejects truncated instructions, mismatched LSCR version/labels, invalid PCs and numeric operands', () => {
    const bytes = program(call(164, 42, 256));
    for (const invalid of [null, {}, {bytes: new Uint8Array(2)}, {bytes:bytes.subarray(0,-1)},
        { bytes, offset:0 }, { bytes, offset:24 }, { bytes, offset:Infinity }, { bytes, offset: 20.2 },
        { bytes, offset:20, maxLines:0 }]) assert.deepEqual(predictStory(invalid), []);
    const wrongVersion = Buffer.from(bytes); wrongVersion.writeUInt32LE(21, 4);
    assert.deepEqual(predict(wrongVersion), []);
    const badEntry = Buffer.from(bytes); badEntry.writeUInt32LE(24, 16);
    assert.deepEqual(predict(badEntry), []);
    for (const tail of [[0,7,100], [5,3], [8,0]]) {
        assert.deepEqual(predict(program(call(164, 42, 256), tail)), []);
    }
    assert.deepEqual(predict(program(call(164, [5,4,0x3f800000], 256))), []);
    assert.deepEqual(predict(program(call(165, 18, 123, 0, 1, 256, 0))), []);
});

// Optional local integration against decompressed BNR copies already owned
// by the user. This test uses paths only when explicitly supplied.
test('local introductory scenes agree with independently indexed voice and image sites', {
    skip: !process.env.WA2_STORY_SAMPLES,
}, async () => {
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const sample = scene => readFile(join(process.env.WA2_STORY_SAMPLES, scene + '.bnr'));
    const intro = predict(await sample('1001'), { offset: 0x168, continuation: true, command: 193 });
    assert.deepEqual(intro.find(h => h.kind === 'background'),
        { kind:'background', group:'bak', name:'B106010.tga', line:1, offset:0x2a0 });
    const bytes = await sample('1002');
    const state = { offset: 0x120, voiceChapter: 1002, voiceOffset: 0 };
    const hits = predict(bytes, state);
    const voices = hits.filter(h => h.group === 'voice');
    assert.deepEqual(voices.map(h => h.offset), [0x48c,0x53c,0x670,0x720,0x854,0x904,0xa38,0xae8,0xc1c,0xccc]);
    for (const [i, v] of voices.entries()) {
        assert.equal(v.name, '1002_000' + i + '_' + (i % 2 ? '99' : '10') + '.ogg');
        assert.equal(v.line, i + 1);
    }
    assert.equal(hits.find(h => h.kind === 'character')?.name, 'tak001111.tga');
    assert.equal(hits.find(h => h.kind === 'bgm')?.id, 3);
    assert.equal(hits.find(h => h.kind === 'se')?.id, 9702);
    assert.equal(predict(bytes, { ...state, offset: 0xfc }).length, 0);
    const duringSpeech = predict(bytes, { ...state, offset: 0x4c4, continuation: true, command: 131, maxLines:5 });
    assert.equal(duringSpeech.find(h => h.group === 'voice').name, voices[1].name);
    assert.equal(duringSpeech.filter(h => h.group === 'voice').length, 5);
});
