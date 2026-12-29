export const privateStreamKey = key => key.startsWith('_stream-index/');
const immutableStreamKey = key => key.startsWith('landing/') || privateStreamKey(key);
// File grants and canonical key checks happen before this storage boundary.
const reply = (body,status=200) => Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const hex = buffer => [...new Uint8Array(buffer)].map(n=>n.toString(16).padStart(2,'0')).join('');
const checksum = object => object.checksums?.sha256 ? hex(object.checksums.sha256) : null;

export async function putFile(request,archive,key) {
  if(immutableStreamKey(key))return reply({error:'immutable_stream_key'},403);
  const condition=request.headers.get('If-None-Match');
  const digest=request.headers.get('X-Content-SHA256');
  if ((condition!==null && condition!=='*')
    || ['If-Match','If-Modified-Since','If-Unmodified-Since','If-Range'].some(name=>request.headers.has(name))) {
    return reply({error:'unsupported_file_condition'},400);
  }
  if ((condition==='*' && !digest) || (digest!==null && !/^[0-9a-f]{64}$/.test(digest))) {
    return reply({error:'invalid_checksum'},400);
  }
  const options={httpMetadata:{contentType:request.headers.get('Content-Type') || 'application/octet-stream'}};
  if (condition==='*') options.onlyIf={etagDoesNotMatch:'*'};
  // R2 verifies the streamed body before committing. Do not trust caller-supplied
  // custom metadata or buffer an entire archive in the Worker's heap.
  if (digest) options.sha256=Uint8Array.from(digest.match(/../g),pair=>parseInt(pair,16)).buffer;
  try {
    const object=await archive.put(key,request.body,options);
    if (!object) return reply({error:'file_exists'},412);
    return reply({key,mime:object.httpMetadata?.contentType || options.httpMetadata.contentType,
      bytes:object.size,sha256:checksum(object),etag:object.httpEtag},201);
  } catch(error) {
    const code=/\((\d+)\)\s*$/.exec(String(error))?.[1];
    if (code==='10037') return reply({error:'checksum_mismatch'},400);
    if (code==='10031') return reply({error:'file_exists'},412);
    return reply({error:'file_upload_failed'},502);
  }
}

// Multipart upload for originals over the platform's request-size limit, full/admin only:
//   POST   ?uploads            -> 201 {key,upload_id}; 412 when the key exists
//   PUT    ?upload_id=&part=N  -> {part,etag}; the etag is the part's MD5
//   POST   ?upload_id=         -> 201 {key,bytes,etag} from a JSON [{part,etag}]
//   DELETE ?upload_id=         -> {aborted:true}
// A multipart object carries no SHA-256: the client compares each part's MD5 and
// the final etag, which is the MD5 of the part MD5s plus the part count.
export const isMultipart = url => url.searchParams.has('uploads') || url.searchParams.has('upload_id') || url.searchParams.has('part');
export async function multipartFile(request,archive,url,key) {
  if(immutableStreamKey(key))return reply({error:'immutable_stream_key'},403);
  const names=[...url.searchParams.keys()].sort().join(),id=url.searchParams.get('upload_id'),route=`${request.method} ${names}`;
  const part=url.searchParams.get('part');
  if(names!=='uploads' && !id) return reply({error:'invalid multipart request'},400);
  try {
    if(route==='POST uploads') {
      if(await archive.head(key)) return reply({error:'file_exists'},412);
      const upload=await archive.createMultipartUpload(key,{httpMetadata:{contentType:request.headers.get('Content-Type') || 'application/octet-stream'}});
      return reply({key,upload_id:upload.uploadId},201);
    }
    if(route==='PUT part,upload_id' && /^[1-9]\d{0,4}$/.test(part) && +part<=10000) {
      const saved=await archive.resumeMultipartUpload(key,id).uploadPart(+part,request.body);
      return reply({part:saved.partNumber,etag:saved.etag});
    }
    if(route==='POST upload_id') {
      const parts=await request.json().catch(()=>null);
      if(!Array.isArray(parts) || !parts.length || !parts.every(p=>Number.isInteger(p?.part) && typeof p.etag==='string')) return reply({error:'invalid multipart request'},400);
      // The key may have appeared while the parts were uploading.
      if(await archive.head(key)) return reply({error:'file_exists'},412);
      const object=await archive.resumeMultipartUpload(key,id).complete(parts.map(p=>({partNumber:p.part,etag:p.etag})));
      return reply({key,bytes:object.size,etag:object.httpEtag},201);
    }
    if(route==='DELETE upload_id') {
      await archive.resumeMultipartUpload(key,id).abort();
      return reply({aborted:true});
    }
  } catch { return reply({error:'file_upload_failed'},502); }
  return reply({error:'invalid multipart request'},400);
}

export function fileHeaders(object) {
  const headers=new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Cache-Control','private, no-store, no-transform');
  headers.set('Accept-Ranges','bytes');
  headers.set('Content-Length',String(object.size));
  // MIME and filenames are untrusted. Applying these to every object also
  // protects SVG/XML or HTML disguised as another type on the authenticated host.
  headers.set('Content-Disposition','attachment');
  headers.set('X-Content-Type-Options','nosniff');
  headers.set('Content-Security-Policy',"sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  if (object.httpEtag) headers.set('ETag',object.httpEtag);
  const sha256=checksum(object);
  if (sha256) headers.set('X-Content-SHA256',sha256);
  return headers;
}

// DELETE /v1/files/<key>: the router admits only full/admin callers, never a
// file grant. Iceberg catalog files need ?catalog=1, since removing a registered
// table's file breaks the events projection. Every delete lands in the feed.
export async function deleteFile(url,archive,key,feed,by) {
  if(immutableStreamKey(key))return reply({error:'immutable_stream_key'},403);
  const names=[...url.searchParams.keys()];
  if (names.length>1 || names.some(n=>n!=='catalog')) return reply({error:'invalid delete request'},400);
  if (key.startsWith('__r2_data_catalog/') && url.searchParams.get('catalog')!=='1') return reply({error:'catalog_key_needs_flag'},403);
  const head=await archive.head(key);
  if (!head) return reply({error:'not found'},404);
  await archive.delete(key);
  const deleted={key,bytes:head.size,etag:head.httpEtag};
  await feed({id:`files:deleted:${crypto.randomUUID()}`,producer:'files',type:'file.deleted',severity:'info',
    title:'Soma file deleted',body:`${key} (${head.size} bytes) was deleted by ${by}.`,data:{...deleted,by}});
  return reply(deleted);
}

// POST /v1/files/rehome {from,to}: admin-only repair for an object whose stored key
// the URL rules cannot address (a literal %). Copies it to a canonical key that does
// not exist yet, checks size and etag, and only then deletes the original.
// ponytail: a multipart original's etag never matches a single-put copy; re-home those by hand.
export async function rehomeFile(request,archive,canonical,feed,by) {
  const body=await request.json().catch(()=>null);
  const {from,to}=body ?? {};
  if (!body || Array.isArray(body) || Object.keys(body).sort().join()!=='from,to'
    || typeof from!=='string' || !from || from.length>1024 || !canonical(to)) return reply({error:'invalid rehome request'},400);
  if(immutableStreamKey(from)||immutableStreamKey(to))return reply({error:'immutable_stream_key'},403);
  const source=await archive.get(from);
  if (!source) return reply({error:'not found'},404);
  const copy=await archive.put(to,source.body,{httpMetadata:source.httpMetadata,customMetadata:source.customMetadata,onlyIf:{etagDoesNotMatch:'*'}});
  if (!copy) return reply({error:'file_exists'},412);
  if (copy.size!==source.size || copy.httpEtag!==source.httpEtag) {
    await archive.delete(to);
    return reply({error:'rehome_mismatch'},502);
  }
  await archive.delete(from);
  const moved={from,to,bytes:copy.size,etag:copy.httpEtag};
  await feed({id:`files:rehomed:${crypto.randomUUID()}`,producer:'files',type:'file.rehomed',severity:'info',
    title:'Soma file re-homed',body:`${from} moved to ${to} (${copy.size} bytes) by ${by}.`,data:{...moved,by}});
  return reply(moved);
}

// GET /v1/files?prefix=&cursor=&limit= over the ARCHIVE binding. `readable` holds
// the caller's granted read prefixes ([''] for full/admin); the listed prefix must
// lie inside one, and R2 keeps every page (cursor included) inside that prefix.
export async function listFiles(request,archive,url,readable) {
  if (request.method!=='GET') return reply({error:'method not allowed'},405);
  const params=url.searchParams,names=[...params.keys()];
  const prefix=params.get('prefix') ?? '',cursor=params.get('cursor'),limit=params.get('limit') ?? '100';
  if (names.some(n=>!['prefix','cursor','limit'].includes(n)) || new Set(names).size!==names.length
    || !/^\d{1,4}$/.test(limit) || +limit<1 || +limit>1000 || cursor==='' || prefix.length>1024
    || /[\x00-\x1f\x7f]/.test(prefix)) return reply({error:'invalid listing request'},400);
  if(privateStreamKey(prefix))return reply({error:'private_stream_key'},403);
  if (!readable.some(granted=>prefix.startsWith(granted))) return reply({error:'insufficient scope'},403);
  let page;
  try { page=await archive.list({prefix,limit:+limit,...(cursor===null?{}:{cursor})}); }
  catch { return reply({error:'file_list_failed'},502); }
  return reply({objects:page.objects.filter(o=>!privateStreamKey(o.key)).map(o=>({key:o.key,size:o.size,uploaded:o.uploaded.toISOString(),etag:o.httpEtag})),
    cursor:page.truncated ? page.cursor : null});
}
