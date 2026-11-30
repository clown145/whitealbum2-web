// Background work only ever fills the same Range cache used by game reads.
const KiB = 1024;
const windowBudget = 4 * 1024 * KiB;
const chunk = 256 * KiB;
const voiceBatch = 512 * KiB;
const now = () => performance.now();

function keyOf(asset) {
    return JSON.stringify([asset.group, asset.name, asset.id, asset.loop]);
}

function asJobs(candidates) {
    const jobs = new Map();
    for (const asset of candidates) {
        const key = keyOf(asset);
        if (!jobs.has(key)) jobs.set(key, { key, asset });
    }
    return [...jobs.values()];
}

function targetLength(group, size) {
    // Long music and environmental sounds only need a head start. Normal
    // gameplay controls decoder seeks and the remaining streaming reads.
    if ((group === 'se' || group === 'bgm') && size > voiceBatch) return chunk;
    return Math.min(size, windowBudget);
}

export class StoryPrefetch {
    #store;
    #resolver;
    #predict;
    #ui;
    #uiKeys;
    #uiCandidates;
    #skin;
    #jobs = [];
    #bytes;
    #scene;
    #offset;
    #signature = '';
    #remaining = windowBudget;
    #recent = new Map();
    #timer;
    #active;
    #enabled = false;
    #closed = false;
    #visible = true;
    #movieUntil = 0;
    #resumeAfterDemand = 0;
    #uiRetryAt = 0;
    #uiRetryDelay = 0;
    #started = 0;
    #counters = { positions: 0, candidates: 0, completed: 0, batches: 0, errors: 0, storyBytes: 0, uiBytes: 0 };

    constructor(store, resolver, predict, uiCandidates) {
        this.#store = store;
        this.#resolver = resolver;
        this.#predict = predict;
        this.#uiCandidates = uiCandidates;
        this.#selectSkin(null);
    }

    #selectSkin(skin) {
        this.#skin = skin;
        this.#ui = asJobs(['dialogue', 'sounds', 'save', 'load', 'settings']
            .flatMap(group => this.#uiCandidates(group, { skin })));
        this.#uiKeys = new Set(this.#ui.map(job => job.key));
    }

    stats() { return { ...this.#counters, ...this.#store.prefetchStats() }; }

    start() {
        if (this.#enabled) return;
        this.#enabled = true;
        this.#started = now();
        this.#schedule(80);
    }

    setVisible(visible) {
        this.#visible = visible;
        if (!visible) this.#active?.controller.abort();
        else this.#schedule(100);
    }

    movieFrame() {
        // The host reports frames 1, 120, 240 ... . Range reads also keep the
        // store's own shorter movie guard active between frame reports.
        this.#movieUntil = now() + 5000;
        this.#active?.controller.abort();
    }

    position(position) {
        if (this.#closed) return;
        if (Number.isInteger(position?.skin) && position.skin >= 0 && position.skin <= 9 && position.skin !== this.#skin) {
            this.#selectSkin(position.skin);
            if (this.#active?.ui && !this.#uiKeys.has(this.#active.keys[0])) this.#active.controller.abort();
            this.#schedule(0);
        }
        const reset = !position || !!position.bytes || position.scene !== this.#scene || position.offset < this.#offset;
        if (position?.bytes) this.#bytes = position.bytes;
        else if (!position || position.scene !== this.#scene) this.#bytes = undefined;
        this.#scene = position?.scene;
        this.#offset = position?.offset;
        let jobs = [];
        if (position && this.#bytes) {
            ++this.#counters.positions;
            try {
                jobs = asJobs(this.#predict({ ...position, bytes: this.#bytes, maxLines: 10 }));
            } catch { ++this.#counters.errors; }
        }
        const signature = JSON.stringify(jobs.map(job => [job.key, job.asset.line <= 5]));
        if (!reset && signature === this.#signature) return;
        if (reset) {
            // After a load, rewind or return to a scene, ask the range store
            // again. A remembered download may already have been evicted.
            for (const key of this.#recent.keys()) {
                if (!this.#uiKeys.has(key)) this.#recent.delete(key);
            }
            for (const job of jobs) this.#recent.delete(job.key);
        }
        this.#signature = signature;
        this.#jobs = jobs;
        this.#remaining = windowBudget;
        this.#counters.candidates += jobs.length;
        const active = this.#active;
        if (active && (reset || (active.ui ? jobs.length : active.keys.some(key => !jobs.some(job => key === job.key))))) {
            active.controller.abort();
        }
        this.#schedule(0);
    }

    dispose() {
        this.#closed = true;
        clearTimeout(this.#timer);
        this.#bytes = undefined;
        this.#active?.controller.abort();
    }

    #schedule(delay) {
        if (!this.#enabled || !this.#bytes?.length || !this.#visible || this.#active || this.#closed) return;
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => { void this.#tick(); }, delay);
    }

    #record(key) {
        let record = this.#recent.get(key);
        if (!record) record = { done: 0 };
        this.#recent.delete(key);
        this.#recent.set(key, record);
        // This table stores progress, never asset bodies. Forget older entries
        // occasionally so OPFS/RAM can be checked again after a long session.
        if (this.#recent.size > 512) this.#recent.delete(this.#recent.keys().next().value);
        return record;
    }

    #pending(job) {
        const entry = this.#recent.get(job.key);
        return !entry?.finished && !(entry?.retryAt > now());
    }

    async #resolve(job, signal, cachedOnly = false) {
        const entry = this.#record(job.key);
        if (!entry.range) {
            const range = cachedOnly ? await this.#resolver.peek?.(job.asset, signal)
                : await this.#resolver.resolve(job.asset, signal);
            if (cachedOnly && range === undefined) return null;
            signal.throwIfAborted();
            if (!range || !range.length) { entry.finished = true; return null; }
            entry.range = range;
            entry.target = targetLength(job.asset.group, range.length);
        }
        return entry;
    }

    async #fill(jobs, index, active) {
        const { signal } = active.controller;
        const first = jobs[index];
        const entry = await this.#resolve(first, signal);
        if (!entry) return;
        const { path, offset } = entry.range;
        let start = offset + entry.done;
        const voice = first.asset.group === 'voice';
        const budget = active.ui ? voiceBatch : Math.min(this.#remaining, voice ? voiceBatch : chunk,
            entry.blockSize ?? Infinity);
        let length = Math.min(entry.target - entry.done, budget);
        if (length <= 0) return;
        const parts = [[entry, length]];
        // Only merge known ranges. UI lookup order sometimes runs backwards
        // through a single archive. Speech stays in forward playback order.
        if ((voice || active.ui) && length === entry.target - entry.done) {
            for (const job of jobs.slice(index + 1)) {
                if (length === budget || (!active.ui && job.asset.group !== 'voice')) break;
                if (!this.#pending(job)) {
                    if (active.ui) continue;
                    break;
                }
                if (!active.ui && job.asset.line > 5 && !this.#store.idleFor(180, 1500)) break;
                let next;
                try { next = await this.#resolve(job, signal, true); }
                catch {
                    signal.throwIfAborted();
                    break;
                }
                if (!next || next.done || next.range.path !== path || next.target > budget - length) break;
                if (active.ui && next.range.offset + next.target === start) start = next.range.offset;
                else if (next.range.offset !== start + length) break;
                active.keys.push(job.key);
                length += next.target;
                parts.push([next, next.target]);
            }
        }
        signal.throwIfAborted();
        const picture = ['background','character','event'].includes(first.asset.kind);
        await this.#store.readAhead(path, start, length, signal, picture);
        signal.throwIfAborted();
        if (active.ui) this.#counters.uiBytes += length;
        else { this.#remaining -= length; this.#counters.storyBytes += length; }
        if (parts.length > 1) ++this.#counters.batches;
        for (const [part, bytes] of parts) {
            part.done += bytes;
            if (part.blockSize) {
                // Grow back after a successful piece on a congested connection.
                part.blockSize = Math.min(voice ? voiceBatch : chunk, part.blockSize * 2);
                part.interruptDelay = 0;
            }
            if (part.done === part.target) {
                part.finished = true;
                ++this.#counters.completed;
            }
        }
    }

    async #tick() {
        // The title and its options already load via ordinary game reads.
        // Only warm story/UI assets while the game reports an active script.
        if (this.#active || this.#closed || !this.#bytes?.length || !this.#visible) return;
        let jobs = this.#jobs;
        let index = this.#remaining > 0 ? jobs.findIndex(job => this.#pending(job)) : -1;
        const ui = index < 0;
        if (ui) { jobs = this.#ui; index = jobs.findIndex(job => this.#pending(job)); }
        if (index < 0) {
            if ([...this.#recent.values()].some(entry => entry.retryAt > now())) this.#schedule(2000);
            return;
        }
        const delay = Math.max(this.#resumeAfterDemand, ui ? this.#uiRetryAt : 0) - now();
        if (delay > 0) { this.#schedule(delay); return; }
        const near = !ui && jobs[index].asset.line <= 5;
        // Streaming music can issue a small demand several times a second.
        // Use the gaps between those reads without delaying game startup.
        const quiet = near ? 80 : ui ? 200 : 180;
        if (now() < this.#movieUntil || now() - this.#started < (ui ? 1200 : quiet) ||
            !this.#store.idleFor(quiet, 1500)) {
            this.#schedule(near ? 100 : 300);
            return;
        }
        const active = { controller: new AbortController(), keys: [jobs[index].key], ui };
        this.#active = active;
        try {
            await this.#fill(jobs, index, active);
            if (ui) this.#uiRetryDelay = 0;
        } catch (error) {
            if (!active.controller.signal.aborted) {
                const entry = this.#record(jobs[index].key);
                const interrupted = error?.name === 'AbortError';
                if (ui) {
                    // A foreground sound or a sick origin affects the entire
                    // menu queue: trying the next atlas immediately only adds traffic.
                    this.#uiRetryDelay = Math.min(60000, Math.max(interrupted ? 1000 : 30000, this.#uiRetryDelay * 2));
                    this.#uiRetryAt = now() + this.#uiRetryDelay;
                } else if (interrupted) {
                    entry.interruptDelay = Math.min(2000, Math.max(200, (entry.interruptDelay ?? 0) * 2));
                    this.#resumeAfterDemand = now() + entry.interruptDelay;
                    entry.blockSize = Math.max(64 * KiB, (entry.blockSize ?? chunk) / 2);
                }
                if (!interrupted) {
                    ++this.#counters.errors;
                    entry.retryAt = now() + (ui ? this.#uiRetryDelay * 2 : 30000);
                }
            }
        } finally {
            this.#active = undefined;
            this.#schedule(ui ? 200 : near ? 0 : 80);
        }
    }
}
