// An absent file is a deletion only if it existed in the common version.
// Comparing content hashes ignores different clocks and identical rewrites.
export function mergeCloudSaves(base, local, remote) {
    const paths = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
    const merged = new Map(), conflicts = [];
    for (const path of [...paths].sort()) {
        const previous = base.get(path) ?? null;
        const here = local.get(path) ?? null;
        const there = remote.get(path) ?? null;
        let result;
        if (here?.hash === there?.hash || there?.hash === previous?.hash) result = here;
        else if (here?.hash === previous?.hash) result = there;
        else {
            conflicts.push({path, base:previous, local:here, remote:there});
            continue;
        }
        if (result) merged.set(path, result);
    }
    return {merged, conflicts};
}
