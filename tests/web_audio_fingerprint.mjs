// A compact power spectrum per block. The same code runs on local references
// and on the actual AudioWorklet render thread; only unit vectors leave the device.
export class Spectrum {
    constructor(rate) {
        this.n = 2048;
        this.bands = 24;
        const n = this.n;
        this.real = new Float64Array(n);
        this.imag = new Float64Array(n);
        this.samples = new Float32Array(n);
        this.window = new Float32Array(n);
        this.reverse = new Uint16Array(n);
        this.cos = new Float64Array(n / 2);
        this.sin = new Float64Array(n / 2);
        this.band = new Int8Array(n / 2);
        for (let i = 0; i < n; ++i) {
            this.window[i] = .5 - .5 * Math.cos(2 * Math.PI * i / n);
            this.reverse[i] = (this.reverse[i >> 1] >> 1) | ((i & 1) * (n >> 1));
        }
        for (let i = 0; i < n / 2; ++i) {
            const angle = -2 * Math.PI * i / n;
            this.cos[i] = Math.cos(angle);
            this.sin[i] = Math.sin(angle);
            const frequency = i * rate / n;
            const band = Math.floor(this.bands * Math.log2(frequency / 55) / Math.log2(12000 / 55));
            this.band[i] = band >= 0 && band < this.bands ? band : -1;
        }
    }
    fingerprint() {
        const {n, real, imag} = this;
        let energy = 0;
        for (let i = 0; i < n; ++i) {
            const value = this.samples[i];
            energy += value * value;
            real[this.reverse[i]] = value * this.window[i];
            imag[this.reverse[i]] = 0;
        }
        if (energy / n < 1e-12) return null;
        for (let step = 2; step <= n; step *= 2) {
            const half = step / 2, stride = n / step;
            for (let start = 0; start < n; start += step) {
                for (let i = 0; i < half; ++i) {
                    const a = start + i, b = a + half, k = i * stride;
                    const r = this.cos[k] * real[b] - this.sin[k] * imag[b];
                    const j = this.sin[k] * real[b] + this.cos[k] * imag[b];
                    real[b] = real[a] - r;
                    imag[b] = imag[a] - j;
                    real[a] += r;
                    imag[a] += j;
                }
            }
        }
        const result = new Float32Array(this.bands);
        for (let i = 1; i < n / 2; ++i) {
            if (this.band[i] >= 0) result[this.band[i]] += real[i] * real[i] + imag[i] * imag[i];
        }
        let mean = 0, norm = 0;
        for (let i = 0; i < result.length; ++i) {
            result[i] = Math.log(1e-5 + result[i] / (energy * n));
            mean += result[i] / result.length;
        }
        for (let i = 0; i < result.length; ++i) {
            result[i] -= mean;
            norm += result[i] * result[i];
        }
        for (let i = 0; i < result.length; ++i) result[i] /= Math.sqrt(norm || 1);
        return result;
    }
}

// Search each time independently. Repeated passages must never be concealed
// by monotonic constraints or by assuming the preceding predicted position.
export function align(observed, references, rate) {
    const half = 5, blockSeconds = 2048 / rate, rows = [];
    const prepared = Object.entries(references).map(([name, values]) => {
        const dims = 24, flat = new Float32Array(values.length * dims);
        for (let i = 0; i < values.length; ++i) if (values[i]) flat.set(values[i], i * dims);
        return {name, flat, frames: values.length};
    });
    for (let i = half; i < observed.length - half; i += 5) {
        const windows = [];
        for (let d = -half; d <= half; d += 2) if (observed[i + d]) windows.push([d, observed[i + d]]);
        if (windows.length < 5) continue;
        const choices = [];
        for (const ref of prepared) {
            const score = new Float64Array(ref.frames);
            for (let j = half; j < ref.frames - half; ++j) {
                let similarity = 0;
                for (const [d, signal] of windows) {
                    const base = (j + d) * 24;
                    for (let k = 0; k < 24; ++k) similarity += ref.flat[base + k] * signal[k];
                }
                score[j] = similarity / windows.length;
            }
            let best = half;
            for (let j = half + 1; j < ref.frames - half; ++j) if (score[j] > score[best]) best = j;
            let alternate = -1;
            for (let j = half; j < ref.frames - half; ++j) {
                if (Math.abs(j - best) * blockSeconds > .8) alternate = Math.max(alternate, score[j]);
            }
            choices.push({name: ref.name, j: best, score: score[best], alternate, scores: score});
        }
        choices.sort((a, b) => b.score - a.score);
        const win = choices[0];
        // A and B can contain the same recording. Report confidence in its
        // time separately from confidence in which encoded section is playing.
        let rival = win.alternate;
        for (const c of choices.slice(1)) {
            for (let j = half; j < c.scores.length - half; ++j) {
                if (Math.abs(j - win.j) * blockSeconds > .8) rival = Math.max(rival, c.scores[j]);
            }
        }
        rows.push({time: i * blockSeconds, at: win.j * blockSeconds, section: win.name,
            score: win.score, margin: win.score - rival, sectionMargin: win.score - (choices[1]?.score || 0)});
    }
    return rows;
}
