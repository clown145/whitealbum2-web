// The device gate lives outside WebAssembly memory so a stale node cannot
// regain access to a queue whose C++ allocation was freed and later reused.
const reading = 1, paused = 2, closed = 4;
const fields = ['callbacks', 'requestedFrames', 'renderedFrames', 'underrunFrames',
    'underrunEvents', 'primingFrames', 'nonSilentFrames', 'timelineGapFrames',
    'underrunQuanta', 'quantumFrames', 'queuedFrames'];
const additive = fields.slice(0, 9);
function counters(shared) { return new Float64Array(shared, 8, fields.length); }
function snapshot(shared, previous) {
    const control = new Int32Array(shared, 0, 2), values = counters(shared);
    for (let attempt = 0; attempt < 3; ++attempt) {
        const version = Atomics.load(control, 1);
        if (version & 1) continue;
        const result = Object.fromEntries(fields.map((name, index) => [name, values[index]]));
        if (version === Atomics.load(control, 1)) return result;
    }
    // A suspended or failed audio thread must never stall the page.
    return previous;
}

export class WorkletRingReader {
    constructor({ heap, control, samples, read, written, fence, capacity, primeFrames }) {
        this.control = new Int32Array(control, 0, 2);
        this.stats = counters(control);
        this.pcm = new Float32Array(heap, samples, capacity * 2);
        this.read = new Uint32Array(heap, read, 1);
        this.written = new Uint32Array(heap, written, 1);
        this.fence = new Int32Array(heap, fence, 1);
        this.mask = capacity - 1;
        this.primeFrames = primeFrames;
        this.started = false;
        this.starved = false;
        this.nextFrame = -1;
    }

    render(left, right, atFrame) {
        const state = Atomics.compareExchange(this.control, 0, 0, reading);
        if (state !== 0) {
            this.nextFrame = -1;
            this.starved = false;
            left.fill(0);
            right.fill(0);
            return !(state & closed);
        }
        try {
            const read = Atomics.load(this.read, 0);
            const available = (Atomics.load(this.written, 0) - read) >>> 0;
            const length = left.length;
            const priming = !this.started && available < this.primeFrames;
            const count = priming ? 0 : Math.min(length, available);
            let audible = 0;
            if (!priming) {
                this.started = true;
                for (let i = 0; i < count; ++i) {
                    const index = ((read + i) & this.mask) * 2;
                    const l = this.pcm[index], r = this.pcm[index + 1];
                    left[i] = l;
                    right[i] = r;
                    if (l || r) ++audible;
                }
                Atomics.store(this.read, 0, (read + count) >>> 0);
            }
            if (count < length) {
                left.fill(0, count);
                right.fill(0, count);
            }
            const missing = priming ? 0 : length - count;
            const gap = this.nextFrame < 0 ? 0 : Math.max(0, atFrame - this.nextFrame);
            this.nextFrame = atFrame + length;
            Atomics.add(this.control, 1, 1);
            this.stats[0] += 1;
            this.stats[1] += length;
            this.stats[2] += count;
            this.stats[3] += missing;
            this.stats[4] += missing && !this.starved ? 1 : 0;
            this.stats[5] += priming ? length : 0;
            this.stats[6] += audible;
            this.stats[7] += gap;
            this.stats[8] += missing > 0 ? 1 : 0;
            this.stats[9] = length;
            this.stats[10] = available - count;
            this.starved = missing > 0;
            Atomics.add(this.control, 1, 1);
        } finally {
            // Release the only possible in-flight reader before the app
            // pthread reclaims its ring, including when a close races a read.
            if (Atomics.and(this.control, 0, ~reading) & closed) {
                Atomics.store(this.fence, 0, 1);
            }
        }
        return true;
    }
}

export async function createWorkletOutput(context) {
    if (!context.audioWorklet || typeof globalThis.AudioWorkletNode !== 'function')
        throw new Error('此浏览器未提供游戏音频需要的 AudioWorklet。');
    await context.audioWorklet.addModule(new URL('./audio-processor.mjs', import.meta.url));
    return new WorkletOutput(context);
}

class WorkletOutput {
    constructor(context) {
        this.context = context;
        // Mute the mixed output after the worklets. Their queues, clocks and
        // counters continue to run independently of the page's volume.
        this.masterGain = context.createGain();
        this.masterGain.connect(context.destination);
        this.devices = new Map();
        this.nextId = 1;
        this.totals = Object.fromEntries(additive.map(name => [name, 0]));
        this.last = null;
        this.error = '';
        context.addEventListener('statechange', () => {
            // A closed context has permanently stopped its rendering thread.
            if (context.state === 'closed') for (const device of this.devices.values()) this.stopped(device);
        });
    }

    setMuted(muted) {
        this.masterGain.gain.setTargetAtTime(muted ? 0 : 1, this.context.currentTime, .018);
    }

    open(heap, samples, read, written, fence, capacity) {
        const control = new SharedArrayBuffer(8 + fields.length * 8);
        const gate = new Int32Array(control, 0, 2);
        Atomics.store(gate, 0, paused);
        const primeFrames = Math.min(capacity, Math.ceil(this.context.sampleRate * .02));
        try {
            const node = new AudioWorkletNode(this.context, 'wa2-stereo-output', {
                numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
                processorOptions: { heap, control, samples, read, written, fence, capacity, primeFrames }
            });
            const id = this.nextId++;
            const device = { node, control, gate, capacity, primeFrames,
                fence: new Int32Array(heap, fence, 1),
                last: Object.fromEntries(fields.map(name => [name, 0])) };
            node.onprocessorerror = () => {
                if (!this.devices.has(id)) return;
                this.error = '浏览器音频处理器出现异常。';
                this.stopped(device);
            };
            node.connect(this.masterGain);
            this.devices.set(id, device);
            return id;
        } catch (error) {
            this.error = String(error);
            return 0;
        }
    }

    stopped(device) {
        // processorerror and a completed context close are delivered after
        // rendering has stopped. The processor can no longer access the heap.
        Atomics.store(device.gate, 0, closed);
        Atomics.store(device.fence, 0, 1);
    }

    pause(id, value) {
        const device = this.devices.get(id);
        if (value) Atomics.or(device.gate, 0, paused);
        else Atomics.and(device.gate, 0, ~paused);
    }

    beginClose(id) {
        const { node, gate } = this.devices.get(id);
        const previous = Atomics.or(gate, 0, closed);
        node.disconnect();
        return (previous & reading) === 0;
    }

    finishClose(id) {
        const device = this.deviceStats(id);
        for (const name of additive) this.totals[name] += device[name];
        this.devices.get(id).node.onprocessorerror = null;
        this.devices.delete(id);
        this.last = device;
    }

    deviceStats(id) {
        const device = this.devices.get(id);
        device.last = snapshot(device.control, device.last);
        return { ...device.last, capacityFrames: device.capacity, primeFrames: device.primeFrames };
    }

    stats() {
        const totals = { ...this.totals };
        const devices = Array.from(this.devices.keys(), id => this.deviceStats(id));
        for (const device of devices) for (const name of additive) totals[name] += device[name];
        const current = devices[0] || this.last || {};
        return { backend: 'AudioWorklet', state: this.context.state, sampleRate: this.context.sampleRate,
            baseLatency: this.context.baseLatency, outputLatency: this.context.outputLatency,
            devices: devices.length, generations: this.nextId - 1, error: this.error,
            capacityFrames: current.capacityFrames || 0, quantumFrames: current.quantumFrames || 0,
            queuedFrames: devices.length ? current.queuedFrames : 0, ...totals };
    }
}
