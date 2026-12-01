import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkletOutput, WorkletRingReader } from '../platform/web/audio-device.mjs';

test('AudioWorklet ring primes, publishes accurate counts and survives pause, wrapping and retirement', async () => {
    const nodes = [];
    class Node {
        constructor(context, name, options) {
            assert.equal(name, 'wa2-stereo-output');
            this.options = options.processorOptions;
            this.consumer = new WorkletRingReader(this.options);
            nodes.push(this);
        }
        connect(destination) { this.destination = destination; }
        disconnect() {}
        quantum(frame) {
            const left = new Float32Array(2), right = new Float32Array(2);
            const live = this.consumer.render(left, right, frame);
            return { live, left: [...left], right: [...right] };
        }
    }
    const original = globalThis.AudioWorkletNode;
    globalThis.AudioWorkletNode = Node;
    try {
        const context = new EventTarget();
        Object.assign(context, { state: 'running', sampleRate: 100, currentTime: 1, destination: {},
            createGain: () => masterGain, audioWorklet: { async addModule() {} } });
        const gainChanges = [];
        const masterGain = {
            gain: { value: 1, setTargetAtTime(...change) { gainChanges.push(change); } },
            connect(destination) { assert.equal(destination, context.destination); }
        };
        const output = await createWorkletOutput(context);
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 3, shared: true });
        const heap = memory.buffer, words = new Uint32Array(heap), samples = new Float32Array(heap, 128, 8);
        const open = () => output.open(memory.buffer, 128, 0, 4, 8, 4);
        const write = values => {
            let written = Atomics.load(words, 1);
            for (const value of values) {
                const at = (written++ & 3) * 2;
                samples[at] = value;
                samples[at + 1] = -value;
            }
            Atomics.store(words, 1, written);
        };
        const id = open(), node = nodes[0];
        assert.equal(node.destination, masterGain);
        const expected = (left, right, live = true) => ({ live, left, right });
        assert.deepEqual(node.quantum(0), expected([0,0],[0,0]));
        output.pause(id, false);
        assert.deepEqual(node.quantum(2), expected([0,0],[0,0]));
        // Both Wasm index wrap and later growth preserve the original ring.
        Atomics.store(words, 0, 0xfffffffe);
        Atomics.store(words, 1, 0xfffffffe);
        write([.25, .5, 1]);
        memory.grow(1);
        output.setMuted(true);
        assert.deepEqual(gainChanges, [[0, 1, .018]]);
        assert.equal(masterGain.gain.value, 1);
        assert.equal(context.state, 'running');
        assert.deepEqual(node.quantum(4), expected([.25,.5],[-.25,-.5]));
        const mutedStats = output.stats();
        assert.equal(mutedStats.renderedFrames, 2);
        context.currentTime = 1.05;
        output.setMuted(false);
        assert.deepEqual(gainChanges, [[0, 1, .018], [1, 1.05, .018]]);
        output.pause(id, true);
        assert.deepEqual(node.quantum(6), expected([0,0],[0,0]));
        output.pause(id, false);
        assert.deepEqual(node.quantum(8), expected([1,0],[-1,0]));
        const stats = output.stats();
        assert.equal(stats.requestedFrames, 6);
        assert.equal(stats.primingFrames, 2);
        assert.equal(stats.underrunFrames, 1);
        assert.equal(stats.renderedFrames, 3);
        assert.equal(stats.nonSilentFrames, 3);
        assert.equal(stats.timelineGapFrames, 0);
        assert.equal(stats.underrunEvents, 1);
        assert.equal(output.beginClose(id), true);
        output.finishClose(id);
        Atomics.store(words, 0, 0);
        Atomics.store(words, 1, 0);
        const next = open();
        output.pause(next, false);
        write([-.5, .75]);
        assert.deepEqual(node.quantum(10), expected([0,0],[0,0], false));
        assert.equal(Atomics.load(words, 0), 0);
        assert.deepEqual(nodes[1].quantum(0), expected([-.5,.75],[.5,-.75]));
        assert.equal(output.stats().renderedFrames, 5);
        // Simulate the processor terminating during publication, with an
        // outstanding close. Diagnostics must return; the app may release.
        const gate = new Int32Array(nodes[1].options.control, 0, 2);
        Atomics.or(gate, 0, 1);
        Atomics.or(gate, 1, 1);
        assert.equal(output.beginClose(next), false);
        assert.equal(output.stats().renderedFrames, 5);
        nodes[1].onprocessorerror();
        assert.equal(Atomics.load(words, 2), 1);
        output.finishClose(next);
        assert.equal(output.stats().devices, 0);
        // Begin a real close between the reader's acquire and release. The
        // pending allocation must be acknowledged only after the samples
        // are copied and the read index is published.
        Atomics.store(words, 0, 0);
        Atomics.store(words, 1, 0);
        Atomics.store(words, 2, 0);
        const final = open();
        output.pause(final, false);
        write([.25, .5]);
        const left = { get length() {
            assert.equal(output.beginClose(final), false);
            assert.equal(Atomics.load(words, 2), 0);
            return 2;
        }};
        nodes[2].consumer.render(left, new Float32Array(2), 20);
        assert.equal(left[1], .5);
        assert.equal(Atomics.load(words, 0), 2);
        assert.equal(Atomics.load(words, 2), 1);
        output.finishClose(final);
    } finally {
        if (original) globalThis.AudioWorkletNode = original;
        else delete globalThis.AudioWorkletNode;
    }
});
