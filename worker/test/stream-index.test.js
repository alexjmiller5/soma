import {expect,test} from 'bun:test';
import {D1Shim} from './d1shim.js';
import {archiveIndexed,enableStreamIndex,indexedRecords,repairStreamIndexes} from '../src/stream-index.js';

function setup(){
  const objects=new Map(),events=[],fail={};
  const archive={
    async put(key,body,options={}){
      if(fail.put?.(key))throw Error('injected storage failure');
      if(options.onlyIf && objects.has(key))return null;
      const bytes=new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key,{bytes,metadata:options.customMetadata??{}});events.push(['put',key]);return {};
    },
    async get(key){
      if(fail.get?.(key))throw Error('injected read failure');
      const o=objects.get(key);if(!o)return null;
      return {size:o.bytes.length,customMetadata:o.metadata,arrayBuffer:async()=>o.bytes.buffer.slice(o.bytes.byteOffset,o.bytes.byteOffset+o.bytes.length)};
    },
    async delete(key){if(fail.delete)throw Error('injected cleanup failure');objects.delete(key);events.push(['delete',key]);},
    async list({prefix,cursor,limit}){
      if(fail.list?.(prefix))throw Error("injected inventory failure");
      const keys=[...objects.keys()].filter(k=>k.startsWith(prefix)).sort();
      const offset=Number(cursor??0), selected=keys.slice(offset,offset+Math.min(limit,fail.listLimit??limit));
      return {objects:selected.map(key=>({key,size:objects.get(key).bytes.length})),truncated:offset+selected.length<keys.length,cursor:String(offset+selected.length)};
    },
  };
  const db=new D1Shim(), original=db.prepare.bind(db);
  db.prepare=sql=>{if(fail.db && /_stream_/.test(sql))throw Error('injected index failure');return original(sql);};
  return {env:{AUTH_DB:db,ARCHIVE:archive},objects,events,fail,archive,db};
}
const key=n=>`landing/sample/2026-12-01T00-00-00.000Z-${n}.json`;
const body=n=>new TextEncoder().encode(` {"tst":${n}} \n`);
const params=(cursor=null,limit=20)=>new URLSearchParams({...cursor?{cursor}:{},limit:String(limit)});

test('archive bytes and idempotent metadata survive an index outage',async()=>{
  const {env,objects,fail,db}=setup();fail.db=true;
  await archiveIndexed(env,'sample',body(1),key('a'),'2026-12-01T00:00:00.000Z');
  expect(objects.get(key('a')).bytes).toEqual(body(1));
  expect([...objects.keys()].some(k=>k.startsWith('_stream-index/pending/'))).toBe(true);
  fail.db=false;
  await repairStreamIndexes(env);
  await enableStreamIndex(env,'sample');
  const p=await (await indexedRecords(env,'sample',params())).json();
  expect(p.entries.map(e=>e.body)).toEqual([' {"tst":1} \n']);
  await repairStreamIndexes(env);
  expect((await db.prepare('SELECT count(*) AS n FROM _stream_records').first()).n).toBe(1);
  expect([...objects.keys()].some(k=>k.startsWith('_stream-index/pending/'))).toBe(false);
});

test('archive failure retains journal and recovery never overwrites different original bytes',async()=>{
  const {env,objects,fail,archive}=setup();fail.put=k=>k.startsWith('landing/');
  await expect(archiveIndexed(env,'sample',body(1),key('a'),'2026-12-01T00:00:00.000Z')).rejects.toThrow();
  fail.put=null;
  await archive.put(key('a'),body(2));
  await repairStreamIndexes(env);
  expect(objects.get(key('a')).bytes).toEqual(body(2));
  expect([...objects.keys()].some(k=>k.startsWith('_stream-index/pending/'))).toBe(true);
});

test('a journal cleanup failure does not turn an archived append into a producer failure',async()=>{
  const {env,fail}=setup();fail.delete=true;
  await archiveIndexed(env,'sample',body(1),key('a'),'2026-12-01T00:00:00.000Z');
  fail.delete=false;
  await repairStreamIndexes(env);await enableStreamIndex(env,'sample');
  expect((await (await indexedRecords(env,'sample',params())).json()).entries).toHaveLength(1);
});

test('bootstrap is metadata-only and sequence pages freeze their high-water mark',async()=>{
  const {env,archive,fail}=setup();
  await archive.put(key('a'),body(1));await archive.put(key('b'),body(2));
  fail.get=k=>k.startsWith('landing/');
  expect((await enableStreamIndex(env,'sample')).state).toBe('ready');
  fail.get=null;
  const first=await (await indexedRecords(env,'sample',params(null,1))).json();
  await archiveIndexed(env,'sample',body(3),key('c'),'2026-12-01T00:00:01.000Z');
  const second=await (await indexedRecords(env,'sample',params(first.next_cursor,1))).json();
  expect(second.entries.map(e=>e.body)).toEqual([' {"tst":2} \n']);expect(second.next_cursor).toBeNull();
  const next=await (await indexedRecords(env,'sample',params(second.checkpoint))).json();
  expect(next.entries.map(e=>e.body)).toEqual([' {"tst":3} \n']);
  const quiet=await (await indexedRecords(env,'sample',params(next.checkpoint))).json();
  expect(quiet.entries).toEqual([]);expect(quiet.checkpoint).toBe(next.checkpoint);
});

test('inventory repair discovers a late key behind a finished storage walk',async()=>{
  const {env,archive}=setup();await archive.put(key('z'),body(1));await enableStreamIndex(env,'sample');
  const initial=await (await indexedRecords(env,'sample',params())).json();
  await archive.put(key('a'),body(2));await repairStreamIndexes(env);
  const next=await (await indexedRecords(env,'sample',params(initial.checkpoint))).json();
  expect(next.entries.map(e=>e.body)).toEqual([' {"tst":2} \n']);
});

test('unfinished bootstrap cannot publish an indexed checkpoint',async()=>{
  const {env,archive,fail}=setup();await archive.put(key('a'),body(1));await archive.put(key('b'),body(2));fail.listLimit=1;
  expect((await enableStreamIndex(env,'sample')).state).toBe('building');
  expect(await indexedRecords(env,'sample',params())).toBeNull();
  expect((await enableStreamIndex(env,'sample')).state).toBe('ready');
});

test('stream and generation cursor mismatches never expose another stream',async()=>{
  const {env}=setup();await enableStreamIndex(env,'sample');await enableStreamIndex(env,'other');
  const p=await (await indexedRecords(env,'sample',params())).json();
  expect((await indexedRecords(env,'other',params(p.checkpoint))).status).toBe(400);
  const parsed=JSON.parse(atob(p.checkpoint));parsed[2]='wrong-generation';
  expect((await indexedRecords(env,'sample',params(btoa(JSON.stringify(parsed))))).status).toBe(409);
});

test('oversized pages are rejected from metadata before loading bodies',async()=>{
  const {env,archive,fail}=setup();
  for(let n=0;n<20;n++)await archive.put(key(String(n)),new Uint8Array(999_999).fill(34));
  await enableStreamIndex(env,'sample');
  let gets=0;fail.get=k=>{if(k.startsWith('landing/'))gets++;return false;};
  expect((await indexedRecords(env,'sample',params())).status).toBe(413);
  expect(gets).toBe(0);
});


test('a broken inventory does not starve another enabled stream',async()=>{
  const {env,archive,fail}=setup();
  await enableStreamIndex(env,'a');await enableStreamIndex(env,'b');
  await archive.put('landing/b/late.json',body(3));
  fail.list=prefix=>prefix==='landing/a/';
  await expect(repairStreamIndexes(env)).rejects.toThrow();
  await repairStreamIndexes(env);
  const p=await (await indexedRecords(env,'b',params())).json();
  expect(p.entries.map(e=>e.body)).toEqual([' {"tst":3} \n']);
});
