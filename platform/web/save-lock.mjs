// The lock belongs to the same origin as the game's OPFS save directory.
// Long-lived game sessions share it; transferring a snapshot needs sole access.
export async function acquireSaveLock(mode, locks = globalThis.navigator?.locks) {
    if (mode !== 'shared' && mode !== 'exclusive') throw new TypeError('Unknown save lock mode');
    if (!locks?.request) {
        if (mode === 'shared') return () => {};
        throw new DOMException('Save transfer requires Web Locks.', 'NotSupportedError');
    }
    return new Promise((granted, reject) => {
        const request = locks.request('wa2-main-save-access', { mode, ifAvailable: true }, lock => {
            if (!lock) {
                granted(null);
                return;
            }
            return new Promise(end => {
                granted(() => {
                    end();
                    return request;
                });
            });
        });
        request.catch(reject);
    });
}

export async function acquireGameSaveLock(hasPendingImport, recoverImport, locks = globalThis.navigator?.locks) {
    for (;;) {
        const shared = await acquireSaveLock('shared', locks);
        if (!shared) return null;
        try {
            if (!await hasPendingImport()) return shared;
        } catch (error) {
            await shared();
            throw error;
        }
        await shared();
        const exclusive = await acquireSaveLock('exclusive', locks);
        if (!exclusive) return null;
        try {
            // Another tab may have recovered it since the shared check.
            if (await hasPendingImport()) await recoverImport();
        } finally {
            await exclusive();
        }
        // There is no atomic exclusive-to-shared downgrade. Recheck under the
        // game lock before letting any worker open a save.
    }
}
