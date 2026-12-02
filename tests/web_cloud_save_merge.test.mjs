import assert from 'node:assert/strict';
import test from 'node:test';
import {mergeCloudSaves} from '../platform/web/cloud-save-merge.mjs';

test('three-way merge follows nonconflicting changes on both devices, including removals', () => {
    const same = {hash:'same'}, old = {hash:'old'}, here = {hash:'here'}, there = {hash:'there'};
    const base = new Map([['left-edit', old], ['right-edit', old], ['left-delete', old], ['right-delete', old]]);
    const local = new Map([['left-edit', here], ['right-edit', old], ['right-delete', old], ['both-add', same], ['left-add', here]]);
    const remote = new Map([['left-edit', old], ['right-edit', there], ['left-delete', old], ['both-add', {...same}], ['right-add', there]]);
    assert.deepEqual(mergeCloudSaves(base, local, remote), {
        merged:new Map([['both-add', same], ['left-add', here], ['left-edit', here], ['right-add', there], ['right-edit', there]]),
        conflicts:[],
    });
});

test('three-way merge exposes a conflict for competing writes and edit versus deletion', () => {
    const old = {hash:'old'}, here = {hash:'here'}, there = {hash:'there'};
    const base = new Map([['remove-versus-edit', old], ['different-edits', old]]);
    const local = new Map([['different-edits', here], ['first-sync-same-slot', here]]);
    const remote = new Map([['remove-versus-edit', there], ['different-edits', there], ['first-sync-same-slot', there]]);
    assert.deepEqual(mergeCloudSaves(base, local, remote), {
        merged:new Map(),
        conflicts:[
            {path:'different-edits', base:old, local:here, remote:there},
            {path:'first-sync-same-slot', base:null, local:here, remote:there},
            {path:'remove-versus-edit', base:old, local:null, remote:there},
        ],
    });
});
