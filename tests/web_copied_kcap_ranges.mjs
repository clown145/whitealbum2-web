// Offline Range-planner audit. Read directory metadata from the supplied copy;
// replay each physical member as a separate cold choice, without reading its
// body, initializing the game, or accessing the network.
import assert from 'node:assert/strict';
import { lstat, open, readdir } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { createResourceReadAhead } from '../platform/web/kcap-read-ahead.mjs';

const base = resolve(process.argv[2] || 'build/web-local-paks');
const MiB = 1024 * 1024;
const cap = Number(process.argv[3] || 8) * MiB;
assert.ok(Number.isSafeInteger(cap) && cap >= MiB && cap <= 16 * MiB);
assert.ok((await lstat(base)).isDirectory());
const result = [];
let audio = 0, movies = 0;
async function bytes(file, offset, count) {
  const data = Buffer.alloc(count);
  const { bytesRead } = await file.read(data,0,count,offset);
  assert.equal(bytesRead,count);
  return data;
}

// Mirror the store's forward-only cache fill for an initially cold, monotonic
// WasmFS stream. A 7-byte probe, a 1 KiB refill, then 4 KiB reads deliberately
// stress extra round trips. The final fread may cross a member by 1023 bytes.
function body(plan, size, start, length, stdio) {
  let cachedEnd = start, count = 0;
  function read(at, n) {
    const end = at + n;
    if (end <= cachedEnd) return;
    const wanted = Math.max(end, at + Math.min(cap, plan.window(at,n,cap), size-at));
    while (cachedEnd < end) {
      cachedEnd = Math.min(wanted, cachedEnd+cap);
      ++count;
    }
  }
  let cursor = start;
  for (const step of [7,1024]) {
    const n = Math.min(start + length - cursor, step);
    read(cursor,n); cursor += n;
  }
  while (cursor < start+length) {
    const n = Math.min(start+length-cursor,4096); read(cursor,n); cursor += n;
  }
  if (stdio) read(start+length-1,Math.min(1024,size-(start+length-1)));
  assert.ok(cachedEnd <= Math.min(size,start+length+(stdio?1023:0)));
  return count;
}

function summarize(path, members, dirReads, plan, size, stdio) {
  const counts = members.map(([at,n]) => body(plan,size,at,n,stdio));
  result.push({path, directoryRequests:dirReads, members:members.length,
    atMostOneBodyRequest:counts.filter(n=>n<=1).length, maxBodyRequests:Math.max(...counts,0),
    largestMemberBytes:Math.max(...members.map(([,n])=>n),0)});
}
async function visit(dir, loose = false) {
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    assert.ok(!entry.isSymbolicLink(), 'Expected a private directory of regular copies');
    const file = join(dir,entry.name);
    if (entry.isDirectory()) {
      if ((!loose && entry.name.toLowerCase()==='grp') || (dir===base && entry.name.toLowerCase()==='ic'))
        await visit(file,entry.name.toLowerCase()==='grp');
      continue;
    }
    const path = relative(base,file).split('\\').join('/');
    if (!entry.isFile() || !(loose ? /\.tga$/i : /\.pak$/i).test(path)) continue;
    const size = (await lstat(file)).size;
    const plan = createResourceReadAhead(path,size);
    if (loose) { summarize(path,[[0,size]],0,plan,size,false); continue; }
    const handle = await open(file,'r');
    try {
      const header = await bytes(handle,0,16);
      if (header.toString('latin1',0,4)==='LAC\0') { ++audio; continue; }
      if (header.toString('hex')==='3026b2758e66cf11a6d900aa0062ce6c') { ++movies; continue; }
      assert.equal(header.toString('ascii',0,4),'KCAP',path);
      const end = 16+44*header.readUInt32LE(12);
      assert.ok(end <= size);
      const rows = await bytes(handle,0,end);
      const members = [];
      for(let at=16; at<end; at+=44) {
        const start=rows.readUInt32LE(at+36), length=rows.readUInt32LE(at+40);
        assert.ok(start>=end && start+length<=size);
        if(length) members.push([start,length]);
      }
      // Only the metadata portion of the planned response is material here.
      let seen = 0, requests = 0;
      while(seen < end) {
        const n = Math.min(seen ? 1024 : 7, end-seen);
        const take = Math.min(end-seen,Math.max(n,plan.window(seen,n,cap)));
        plan.observe(seen,rows.subarray(seen,seen+take),size);
        seen += take; ++requests;
      }
      summarize(path,members,requests,plan,size,true);
    } finally { await handle.close(); }
  }
}
await visit(base);
for (const item of result.filter(x=>x.directoryRequests)) console.log(JSON.stringify(item));
const groups = Object.groupBy(result,x=>x.directoryRequests ? 'KCAP' : 'loose');
for(const [type,group] of Object.entries(groups)) console.log(JSON.stringify({type, objects:group.length,
  members:group.reduce((n,v)=>n+v.members,0), oneBody:group.reduce((n,v)=>n+v.atMostOneBodyRequest,0),
  maxBodyRequests:Math.max(...group.map(v=>v.maxBodyRequests)),maxRangeMiB:cap/MiB}));
console.log(JSON.stringify({otherAudioBanks:audio,otherMovies:movies}));
