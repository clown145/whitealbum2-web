import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireGameSaveLock, acquireSaveLock } from '../platform/web/save-lock.mjs';

test('each game holds a shared lock through shutdown and transfers have exclusive access', {
    skip: !globalThis.navigator?.locks?.request,
}, async () => {
    const firstGame = await acquireSaveLock('shared');
    const secondGame = await acquireSaveLock('shared');
    assert.equal(await acquireSaveLock('exclusive'), null);
    await firstGame();
    assert.equal(await acquireSaveLock('exclusive'), null);
    await secondGame();
    const transfer = await acquireSaveLock('exclusive');
    assert.equal(await acquireSaveLock('shared'), null);
    assert.equal(await acquireSaveLock('exclusive'), null);
    await transfer();
    await transfer();
    const nextGame = await acquireSaveLock('shared');
    await nextGame();
});

test('transfer is unavailable without Web Locks and a blocked lock request cannot bypass transfer', async () => {
    assert.doesNotThrow(await acquireSaveLock('shared', {}));
    await assert.rejects(acquireSaveLock('exclusive', {}), { name: 'NotSupportedError' });
    const denied = new DOMException('Storage access denied', 'SecurityError');
    for (const mode of ['shared', 'exclusive']) {
        await assert.rejects(acquireSaveLock(mode, { request(name, options) {
            assert.equal(name, 'wa2-main-save-access');
            assert.deepEqual(options, { mode, ifAvailable: true });
            return Promise.reject(denied);
        }}), { name: 'SecurityError' });
    }
});

test('interrupted import is recovered exclusively and checked again under the game lock', {
    skip: !globalThis.navigator?.locks?.query,
}, async () => {
    let pending = true;
    const checks = [];
    const heldMode = async () => (await navigator.locks.query()).held.find(lock => lock.name === 'wa2-main-save-access')?.mode;
    const release = await acquireGameSaveLock(async () => {
        checks.push(await heldMode());
        return pending;
    }, async () => {
        assert.equal(await heldMode(), 'exclusive');
        pending = false;
    });
    assert.deepEqual(checks, ['shared', 'exclusive', 'shared']);
    assert.equal(await heldMode(), 'shared');
    await release();
    await assert.rejects(acquireGameSaveLock(() => true, () => { throw Error('bad journal'); }), /bad journal/);
    assert.equal(await heldMode(), undefined);
});

test('no-lock browsers may play only if the previous import was complete', async () => {
    const recover = () => assert.fail('attempted unsafe recovery');
    const noLock = {};
    const release = await acquireGameSaveLock(() => false, recover, noLock);
    await release();
    await assert.rejects(acquireGameSaveLock(() => true, recover, noLock), { name: 'NotSupportedError' });
});
