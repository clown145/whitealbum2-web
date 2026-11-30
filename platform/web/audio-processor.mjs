import { WorkletRingReader } from './audio-device.mjs';

class StereoOutput extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.ring = new WorkletRingReader(options.processorOptions);
    }
    process(_inputs, outputs) {
        const channels = outputs[0];
        if (channels.length !== 2) return true;
        return this.ring.render(channels[0], channels[1], currentFrame);
    }
}

registerProcessor('wa2-stereo-output', StereoOutput);
