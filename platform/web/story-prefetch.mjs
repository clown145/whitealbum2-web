// Background work only ever fills the same Range cache used by game reads.
const KiB = 1024;
const MiB = 1024 * KiB;
const nearLines = 10;
const windowLines = 40;
const sceneChanges = 2;
const nearBudget = 16 * MiB;
const windowBudget = 64 * MiB;
const uiBudget = 4 * MiB;
const maxFillBytes = 8 * MiB;
const voiceBatch = 512 * KiB;
const now = () => performance.now();

class WindowFull extends Error {}

function keyOf(asset) {
    return JSON.stringify([asset.group, asset.name, asset.id, asset.loop]);
}

function asJobs(candidates) {
    const jobs = new Map();
    for (const asset of candidates) {
        const key = keyOf(asset);
        if (!jobs.has(key)) jobs.set(key, { key, asset, near: asset.line <= nearLines });
    }
    return [...jobs.values()];
}

function scriptJob(scene, group, directory, kind, line) {
    return { key: JSON.stringify(['script', group?.toLowerCase(), directory?.toLowerCase(), scene.toLowerCase(), kind]),
        script: { scene, group, directory, kind }, near: line <= nearLines };
}

function targetLength(group, size, ui) {
    // Long music and environmental sounds only need a head start. Normal
    // gameplay controls decoder seeks and the remaining streaming reads.
    if ((group === 'se' && size > 4 * MiB) || (group === 'bgm' && size > MiB)) return 512 * KiB;
    return ui ? Math.min(size, uiBudget) : size;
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
    #windowKeys = new Set();
    #position;
    #signature = '';
    #scripts = new Map();
    #blocked = new Set();
    #deferredNear = new Set();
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
    #counters = { positions: 0, candidates: 0, completed: 0, batches: 0, errors: 0, storyBytes: 0, scriptBytes: 0, uiBytes: 0 };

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

    stats() {
        return { ...this.#counters, nearBytes: this.#used(true), windowBytes: this.#used(false),
            ...this.#store.prefetchStats() };
    }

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
        const previous = this.#position;
        const sameScene = position?.scene === previous?.scene &&
            (position?.group === undefined || previous?.group === position.group) &&
            (position?.directory === undefined || previous?.directory === position.directory);
        const reset = !position || !!position.bytes || !sameScene || position.offset < previous?.offset;
        if (reset) {
            // After a load, rewind or return to a scene, ask the range store
            // again. A remembered download may already have been evicted.
            for (const key of this.#recent.keys()) {
                if (!this.#uiKeys.has(key) && !this.#scripts.has(key)) this.#recent.delete(key);
            }
        }
        const bytes = position?.bytes ?? (sameScene ? previous?.bytes : undefined);
        this.#position = bytes?.length ? { ...position, bytes,
            group: position.group ?? (sameScene ? previous?.group : undefined),
            directory: position.directory ?? (sameScene ? previous?.directory : undefined) } : undefined;
        if (this.#position) ++this.#counters.positions;
        this.#refresh(reset);
    }

    #plan() {
        if (!this.#position) return [];
        const jobs = new Map();
        const visited = new Set();
        let current = this.#position;
        let crossings = 0;
        const scan = input => {
            const result = this.#predict({ ...input, maxLines: windowLines });
            const hints = Array.isArray(result) ? result : result.hints;
            for (const job of asJobs(hints.filter(asset => asset.line <= windowLines))) {
                if (!jobs.has(job.key)) jobs.set(job.key, job);
            }
            return result.next;
        };
        for (;;) {
            let next = scan(current);
            if (!this.#resolver.scriptRange || !next || !Number.isInteger(next.line) ||
                next.line < (current.firstLine ?? 1) || next.line > windowLines) break;
            if (next.kind === 'text' && !current.text && current.scene) {
                const text = scriptJob(current.scene, current.group, current.directory, 'txt', next.line);
                jobs.set(text.key, text);
                if (!this.#scripts.has(text.key)) break;
                next = scan({ ...current, text: this.#scripts.get(text.key) });
            }
            if (next?.kind !== 'scene' || typeof next.scene !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(next.scene) ||
                !Number.isInteger(next.label) || !Number.isInteger(next.line) ||
                next.line < (current.firstLine ?? 1) || next.line > windowLines || crossings >= sceneChanges) break;
            const group = next.group ?? current.group;
            const directory = next.directory ?? current.directory;
            const binary = scriptJob(next.scene, group, directory, 'bnr', next.line);
            const text = scriptJob(next.scene, group, directory, 'txt', next.line);
            const target = JSON.stringify([binary.key, next.label]);
            if (visited.has(target)) break;
            visited.add(target);
            if (!jobs.has(binary.key)) jobs.set(binary.key, binary);
            if (!jobs.has(text.key)) jobs.set(text.key, text);
            const bytes = this.#scripts.get(binary.key);
            const strings = this.#scripts.get(text.key);
            if (!bytes || !strings) break;
            ++crossings;
            current = { ...next.state, scene: next.scene, group, directory, label: next.label, bytes,
                text: strings, firstLine: next.line };
        }
        return [...jobs.values()];
    }

    #refresh(reset = false) {
        let jobs;
        try { jobs = this.#plan(); }
        catch { ++this.#counters.errors; jobs = []; }
        const signature = JSON.stringify(jobs.map(job => [job.key, job.near]));
        if (!reset && signature === this.#signature) return;
        const formerNear = new Set(this.#jobs.filter(job => job.near).map(job => job.key));
        const keys = new Set(jobs.map(job => job.key));
        for (const key of this.#scripts.keys()) {
            if (!keys.has(key)) { this.#scripts.delete(key); this.#recent.delete(key); }
        }
        this.#signature = signature;
        this.#jobs = jobs;
        this.#windowKeys = keys;
        this.#blocked.clear();
        this.#deferredNear.clear();
        this.#counters.candidates += jobs.length;
        const active = this.#active;
        const newNear = () => this.#available(true) > 0 && jobs.some(job =>
            job.near && !formerNear.has(job.key) && this.#pending(job));
        if (active && (reset || (active.ui ? jobs.length :
            active.keys.some(key => !keys.has(key)) || (!active.near && newNear())))) {
            active.controller.abort();
        }
        this.#schedule(0);
    }

    dispose() {
        this.#closed = true;
        clearTimeout(this.#timer);
        this.#position = undefined;
        this.#scripts.clear();
        this.#active?.controller.abort();
    }

    #schedule(delay) {
        if (!this.#enabled || !this.#position || !this.#visible || this.#active || this.#closed) return;
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => { void this.#tick(); }, delay);
    }

    #record(key) {
        let record = this.#recent.get(key);
        if (!record) record = { done: 0 };
        this.#recent.delete(key);
        this.#recent.set(key, record);
        // Keep the active window accounted for even when a scene has many cues.
        if (this.#recent.size > 512) {
            for (const old of this.#recent.keys()) {
                if (!this.#windowKeys.has(old) && !this.#uiKeys.has(old)) { this.#recent.delete(old); break; }
            }
        }
        return record;
    }

    #pending(job) {
        const entry = this.#recent.get(job.key);
        return !entry?.finished && !(entry?.retryAt > now());
    }

    #used(nearOnly) {
        const ranges = [];
        for (const job of this.#jobs) {
            if (nearOnly && !job.near) continue;
            const entry = this.#recent.get(job.key);
            if (entry?.done) {
                const { path, offset } = entry.range;
                ranges.push([path, offset, offset + entry.done]);
            }
            if (entry?.directories) ranges.push(...entry.directories);
        }
        ranges.sort(([path, start], [other, from]) => path < other ? -1 : path > other ? 1 : start - from);
        let total = 0, path, end = 0;
        for (const [name, start, stop] of ranges) {
            if (name !== path) { path = name; end = 0; }
            total += Math.max(0, stop - Math.max(start, end));
            end = Math.max(stop, end);
        }
        return total;
    }

    #available(near) {
        return Math.max(0, Math.min(windowBudget - this.#used(false), near ? nearBudget - this.#used(true) : Infinity));
    }

    async #resolve(job, active, cachedOnly = false) {
        const { signal } = active.controller;
        const entry = this.#record(job.key);
        if (!entry.range) {
            const readDirectory = async (path, offset, length, signal, picture, member) => {
                const end = offset + length;
                const known = entry.directories?.some(([name, start, stop]) => name === path && start === offset && stop === end);
                if (!active.ui && !known && length > this.#available(active.near)) throw new WindowFull();
                const bytes = await this.#store.readAhead(path, offset, length, signal, picture, member);
                signal?.throwIfAborted();
                if (!active.ui && !known) (entry.directories ??= []).push([path, offset, end]);
                return bytes;
            };
            let range;
            if (job.script) {
                const { scene, group, kind, directory } = job.script;
                const scope = directory === undefined ? group : { group, directory };
                range = await this.#resolver.scriptRange(scene, scope, kind, signal, readDirectory);
            } else if (cachedOnly) range = await this.#resolver.peek?.(job.asset, signal);
            else range = await this.#resolver.resolve(job.asset, signal, readDirectory);
            if (cachedOnly && range === undefined) return null;
            signal.throwIfAborted();
            if (!range || !range.length) { entry.finished = true; return null; }
            entry.range = range;
            entry.target = job.script ? range.length : targetLength(job.asset.group, range.length, active.ui);
            if (entry.target > windowBudget || (job.script && entry.target > maxFillBytes)) {
                entry.finished = true;
                return null;
            }
        }
        return entry;
    }

    async #fill(jobs, index, active) {
        const { signal } = active.controller;
        const first = jobs[index];
        const entry = await this.#resolve(first, active);
        if (!entry) return;
        const { path, offset } = entry.range;
        const budget = active.ui ? uiBudget : Math.min(maxFillBytes, this.#available(active.near));
        if (first.script) {
            if (entry.target > budget) throw new WindowFull();
            const bytes = await this.#store.readAhead(path, offset, entry.target, signal, false, true);
            signal.throwIfAborted();
            entry.done = entry.target;
            entry.finished = true;
            this.#counters.scriptBytes += entry.target;
            const decoded = this.#resolver.decodeScript(entry.range, bytes, first.script.kind);
            if (decoded instanceof Uint8Array) this.#scripts.set(first.key, decoded);
            this.#refresh();
            return;
        }
        let start = offset + entry.done;
        const voice = first.asset.group === 'voice';
        let length = Math.min(entry.target - entry.done, budget);
        if (length <= 0) throw new WindowFull();
        const parts = [[entry, length]];
        const batchLimit = Math.min(budget, Math.max(voiceBatch, length));
        // Only merge known ranges. UI lookup order sometimes runs backwards
        // through a single archive. Speech stays in forward playback order.
        if ((voice || active.ui) && length === entry.target - entry.done) {
            for (const job of jobs.slice(index + 1)) {
                if (length === batchLimit || (!active.ui && job.asset?.group !== 'voice')) break;
                if (!this.#pending(job)) {
                    if (active.ui) continue;
                    break;
                }
                if (active.near && !job.near) break;
                let next;
                try { next = await this.#resolve(job, active, true); }
                catch {
                    signal.throwIfAborted();
                    break;
                }
                if (!next || next.done || next.range.path !== path || next.target > batchLimit - length) break;
                if (active.ui && next.range.offset + next.target === start) start = next.range.offset;
                else if (next.range.offset !== start + length) break;
                active.keys.push(job.key);
                length += next.target;
                parts.push([next, next.target]);
            }
        }
        signal.throwIfAborted();
        const picture = ['background','character','event'].includes(first.asset.kind);
        await this.#store.readAhead(path, start, length, signal, picture, true);
        signal.throwIfAborted();
        if (active.ui) this.#counters.uiBytes += length;
        else this.#counters.storyBytes += length;
        if (parts.length > 1) ++this.#counters.batches;
        for (const [part, bytes] of parts) {
            part.done += bytes;
            part.interruptDelay = 0;
            if (part.done === part.target) {
                part.finished = true;
                ++this.#counters.completed;
            }
        }
    }

    async #tick() {
        // The title and its options already load via ordinary game reads.
        // Only warm story/UI assets while the game reports an active script.
        if (this.#active || this.#closed || !this.#position || !this.#visible) return;
        let jobs = this.#jobs;
        const pending = job => !this.#blocked.has(job.key) && this.#pending(job);
        let index = this.#available(true) > 0 ? jobs.findIndex(job => job.near &&
            !this.#deferredNear.has(job.key) && pending(job)) : -1;
        const near = index >= 0;
        if (!near && this.#available(false) > 0) index = jobs.findIndex(pending);
        const ui = index < 0;
        if (ui) { jobs = this.#ui; index = jobs.findIndex(job => this.#pending(job)); }
        if (index < 0) {
            if ([...this.#recent.values()].some(entry => entry.retryAt > now())) this.#schedule(2000);
            return;
        }
        const delay = Math.max(this.#resumeAfterDemand, ui ? this.#uiRetryAt : 0) - now();
        if (delay > 0) { this.#schedule(delay); return; }
        // Streaming music can issue a small demand several times a second.
        // Use the gaps between those reads without delaying game startup.
        const quiet = near ? 80 : ui ? 200 : 180;
        if (now() < this.#movieUntil || now() - this.#started < (ui ? 1200 : quiet) ||
            !this.#store.idleFor(quiet, 1500)) {
            this.#schedule(near ? 100 : 300);
            return;
        }
        const active = { controller: new AbortController(), keys: [jobs[index].key], ui, near };
        this.#active = active;
        try {
            await this.#fill(jobs, index, active);
            if (ui) this.#uiRetryDelay = 0;
            else await this.#store.settleCacheWrites?.(active.controller.signal);
        } catch (error) {
            if (!active.controller.signal.aborted && error instanceof WindowFull) {
                (near ? this.#deferredNear : this.#blocked).add(jobs[index].key);
            } else if (!active.controller.signal.aborted) {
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
