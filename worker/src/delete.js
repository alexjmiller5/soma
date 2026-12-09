import { hashToken } from './auth.js';
import { editAuditWriter } from './edit-audit.js';
import { ROW_DELETE_RECEIPTS_DDL } from './governance-isolation.js';
import { commitPreparedPatch, preparePatch, validRowRevision } from './patch.js';
import { authorizeRowDelete, scopedTable } from './scopes.js';
import { qident } from './validate.js';
import { restrictedColumns } from './restricted-tables.js';
import { checkedReads, queryBudget } from './write.js';

const reply = (error,status) => Response.json({error},{status});
const initialized = new WeakSet();

export async function deleteRow(request,tenant,env,restricted=new Map()) {
  if(request.method!=='POST') return reply('method_not_allowed',405);
  let body;
  try { body=await request.json(); } catch { return reply('invalid_delete',400); }
  if(restrictedColumns(restricted,body?.table) || !authorizeRowDelete(tenant.scopes,body)) return reply('insufficient scope',403);
  if(Object.keys(body).sort().join(',')!=='expected_revision,id,idempotency_key,table'
    || typeof body.id!=='string' || !body.id.trim() || !validRowRevision(body.expected_revision)
    || typeof body.idempotency_key!=='string' || !/^[A-Za-z0-9._-]{1,128}$/.test(body.idempotency_key)) {
    return reply('invalid_delete',400);
  }

  const {table,id,expected_revision:revision,idempotency_key:key}=body;
  const [receiptKey,requestHash]=await Promise.all([
    hashToken(JSON.stringify([tenant.hash,key])),
    hashToken(JSON.stringify([table,id,revision.updated_at,revision.hub_at])),
  ]);
  const audit=await editAuditWriter(env,tenant);
  if(!initialized.has(tenant.db)){
    await tenant.db.prepare(ROW_DELETE_RECEIPTS_DDL).run();
    initialized.add(tenant.db);
  }
  const db=queryBudget(tenant.db,750);
  const view=checkedReads(db);
  await scopedTable(view,table,true,[id]);
  const readReceipt=source=>source.prepare(
    'SELECT request_hash,updated_at,hub_at FROM _governance_row_deletes WHERE receipt_key=?'
  ).bind(receiptKey).first();
  const receipt=(updated_at,hub_at)=>({id,deleted_at:updated_at,revision:{updated_at,hub_at}});
  const replay=row=>row.request_hash===requestHash
    ? Response.json(receipt(row.updated_at,row.hub_at))
    : reply('idempotency_conflict',409);
  const previous=await readReceipt(view);
  if(previous) return replay(previous);

  const operationId=audit ? crypto.randomUUID() : null;
  const plan=await preparePatch(db,{table,id,expected_revision:revision},null,{softDelete:true,view,operationId});
  let result=plan;
  if(!(plan instanceof Response)){
    const saved=db.prepare(`INSERT INTO _governance_row_deletes(receipt_key,request_hash,updated_at,hub_at)
      VALUES (?,?,?,(SELECT hub_at FROM ${qident(table)} WHERE id=? AND updated_at=?))`)
      .bind(receiptKey,requestHash,plan.updatedAt,id,plan.updatedAt);
    const auditStatements=audit ? await audit.direct(db,table,plan.transitions,[{id,deleted_at:plan.updatedAt}],'soft-delete',operationId) : [];
    result=await commitPreparedPatch(plan,{after:[saved,...auditStatements]});
  }
  if(!(result instanceof Response)) return Response.json(receipt(result.revision.updated_at,result.revision.hub_at));
  // A competing same-key commit can win after the first receipt read.
  if(result.status===409){
    const committed=await readReceipt(db);
    if(committed) return replay(committed);
  }
  return result;
}
