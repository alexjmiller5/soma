import {expect,test} from 'bun:test';
import worker from '../src/index.js';
import {ensureAuthReady,hashToken} from '../src/auth.js';
import {D1Shim} from './d1shim.js';

async function fixture(){
 const DB=new D1Shim(),AUTH_DB=new D1Shim();
 DB.db.exec(`CREATE TABLE usage(id TEXT PRIMARY KEY,day TEXT,at TEXT,app TEXT,minutes REAL,counted INTEGER,updated_at TEXT,deleted_at TEXT);
 CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,kind TEXT,deleted_at TEXT);
 CREATE TABLE catalog_properties(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,type TEXT,options TEXT,inputs TEXT,deleted_at TEXT);
 INSERT INTO catalog_tables VALUES ('usage','table',NULL);
 INSERT INTO catalog_properties(id,tbl,col,type) VALUES ('1','usage','day','date'),('2','usage','app','text'),('3','usage','minutes','number'),('4','usage','counted','bool'),('5','usage','at','datetime');
 INSERT INTO usage VALUES ('a','2026-01-01','2026-01-01T05:10:00.000Z','Maps',10,1,'r',NULL),('b','2026-01-01','2026-01-01T05:50:00.000Z','Maps',5.5,1,'r',NULL),
  ('c','2026-01-01','2026-01-01T06:00:00.000Z','Mail',NULL,1,'r',NULL),('d','2026-01-02','2026-01-02','Maps',7,1,'r',NULL),
  ('e','2026-01-02',NULL,'Maps',90,0,'r',NULL),('f','2026-01-02',NULL,'Maps',90,1,'r','gone');`);
 await ensureAuthReady(AUTH_DB);
 for(const [name,scopes] of [['narrow','tables:read:usage'],['wide','tables:read']])
  AUTH_DB.db.query('INSERT INTO _tokens(hash,name,scopes) VALUES (?,?,?)').run(await hashToken(name),name,scopes);
 const env={HUB_TOKEN:'root',DB,AUTH_DB};
 return (body,token='root')=>worker.fetch(new Request('https://hub.test/v1/rows/totals',{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)}),env,{waitUntil(){}});
}
const counted={table:'usage',filters:[{column:'counted',op:'eq',value:true}]};

test('totals add up every live row the view keeps',async()=>{
 const call=await fixture();
 const response=await call({view:counted,by:['day','app'],sum:'minutes'},'wide');
 expect(response.status).toBe(200);
 expect((await response.json()).rows).toEqual([
  {day:'2026-01-01',app:'Mail',_rows:1,_sum:null,_values:0},
  {day:'2026-01-01',app:'Maps',_rows:2,_sum:15.5,_values:2},
  {day:'2026-01-02',app:'Maps',_rows:1,_sum:7,_values:1}]);
});

test('timed columns are cut to the hour and dates stay whole',async()=>{
 const call=await fixture();
 expect((await (await call({view:counted,by:['at'],hours:['at']})).json()).rows).toEqual([
  {at:'2026-01-01T05:00:00.000Z',_rows:2},{at:'2026-01-01T06:00:00.000Z',_rows:1},{at:'2026-01-02',_rows:1}]);
});

test('totals refuse narrow readers, unknown columns and malformed requests',async()=>{
 const call=await fixture();
 expect((await call({view:counted,by:['day']},'narrow')).status).toBe(403);
 for(const body of [{},{view:counted},{view:counted,by:[]},{view:counted,by:['day','day']},{view:counted,by:['secret']},{view:counted,by:['day'],sum:'day'},
  {view:counted,by:['day'],hours:['at']},{view:{table:'_tokens'},by:['id']},{view:counted,by:['day"']},{view:counted,by:['day'],extra:1}])
  expect((await call(body)).status).toBe(400);
});
