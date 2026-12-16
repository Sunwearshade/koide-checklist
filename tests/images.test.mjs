// Imágenes de checklist como documentos independientes y envíos apartados. Sin base de datos.
import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {flattenState,stateFromEntries,diffState} from '../client/state-codec.mjs';
import {checkRequest,validate,authorize,keyOf} from '../src/rules.mjs';
import {auditJson} from '../src/store.mjs';
const pic=(n,size=100)=>'data:image/jpeg;base64,'+String.fromCharCode(65+n).repeat(size);
const image=(id,n,size)=>({id,data:pic(n,size),checklist:'B',item:'caliper',editor:'Omar',uploadedAt:'2026-11-23T20:00:00.000Z',uploadedBy:'omar'});

// 1. Codec: una fotografía = un documento; agregar otra no reenvía las anteriores ni el documento heredado customImages.
const legacy={'custom-old-1':pic(0,480*1024)};
const entries=[{bucket:'meta',key:'customImages',version:3,value:legacy},{bucket:'checklistImages',key:'custom-a',version:1,value:image('custom-a',1)}];
const loaded=stateFromEntries(entries);
assert.deepEqual(loaded.customImages,legacy);assert.equal(loaded.checklistImages.length,1);
const next=structuredClone(loaded);next.checklistImages.push(image('custom-b',2,700*1024));
let changes=diffState(loaded,next,entries);
assert.deepEqual(changes.map(c=>[c.bucket,c.key,c.version]),[['checklistImages','custom-b',null]]);
assert(!JSON.stringify(changes).includes(legacy['custom-old-1'].slice(0,2000)),'no se reenvía la imagen heredada');
assert(JSON.stringify(changes).length<760*1024,'el envío pesa lo de la foto nueva, no el acumulado');
// Varias fotografías en un mismo guardado: un documento por foto.
const many=structuredClone(loaded);for(let i=0;i<5;i++)many.checklistImages.push(image('custom-m'+i,i,50*1024));
assert.equal(diffState(loaded,many,entries).length,5);
console.log('PASS: codec — una foto por documento, sin reenviar las existentes ni customImages, varias fotos.');

// 2. Reglas del servidor.
const req=ops=>({requestId:'11111111-2222-4333-8444-555555555555',changes:ops});
checkRequest(req([{bucket:'checklistImages',key:'custom-b',version:null,value:image('custom-b',2)}]));
const map=list=>new Map(list.map(e=>[keyOf(e.bucket,e.key),e]));
const ok=image('custom-b',2),op={bucket:'checklistImages',key:'custom-b',version:null,value:ok};
validate(map([{bucket:'checklistImages',key:'custom-b',version:1,value:ok}]),[op],true);
for(const [label,bad]of [['svg',{...ok,data:'data:image/svg+xml;base64,PHN2Zz4='}],['script',{...ok,data:'javascript:alert(1)'}],['checklist',{...ok,checklist:'X'}],['id',{...ok,id:'otro'}],['sin cuenta',{...ok,uploadedBy:''}],['punto',{...ok,item:''}]])
 assert.throws(()=>validate(map([{bucket:'checklistImages',key:'custom-b',version:1,value:bad}]),[{...op,value:bad}],true),/Imagen de checklist inválida/,label);
assert.throws(()=>authorize(op,undefined,false),e=>e.status===403,'solo administración agrega imágenes');
console.log('PASS: reglas — formato JPG/PNG/WebP, checklist y punto válidos, cuenta del servidor, solo administración.');

// 3. Auditoría: guarda la huella de la imagen, nunca el base64.
const audited=JSON.parse(auditJson('checklistImages','custom-b',image('custom-b',2,700*1024)));
assert.equal(audited.data.length,'data:image/jpeg;base64,'.length+700*1024);assert.match(audited.data.sha256,/^[0-9a-f]{64}$/);assert.equal(audited.item,'caliper');
const legacyAudit=auditJson('meta','customImages',legacy);assert(legacyAudit.length<300,'customImages heredado se audita por huella');assert(!legacyAudit.includes('base64'));
assert.equal(auditJson('records','r1',{id:'r1',photo:''}),JSON.stringify({id:'r1',photo:''}),'el resto de la auditoría no cambia');
assert.equal(auditJson('records','r1',null),null);
console.log('PASS: auditoría — huella sha256 y tamaño en lugar del base64; otros documentos sin cambio.');

// 4. Envíos apartados: reintentar vuelve a la bandeja, el servidor confirma y se libera; nunca queda sin copia.
let pending=null,shelved=null,posted=[],answer='ok';
const ctx=vm.createContext({console,URL,location:{href:'https://local.test/',origin:'https://local.test',protocol:'https:'},structuredClone,crypto:globalThis.crypto,AbortController,setTimeout,clearTimeout,document:{getElementById:()=>null,querySelectorAll:()=>[]},state:{},flattenState,stateFromEntries,diffState});
vm.runInContext(fs.readFileSync(new URL('../client/server-storage.js',import.meta.url),'utf8'),ctx);
ctx.mockOutbox=async(w,v)=>{if(w)pending=v;return pending};ctx.mockShelf=async(w,v)=>{if(w)shelved=v;return shelved};
ctx.mockRequest=async(path,o)=>{if(path==='session')return {user:'omar',canWrite:true,csrf:'t'};if(path==='state')return {entries:[]};if(path==='changes'){posted.push(JSON.parse(o.body).requestId);if(answer==='network')throw Error('No se pudo confirmar la conexión.');if(answer==='409')throw Object.assign(Error('Otro equipo modificó el registro.'),{status:409});return {saved:true}}};
let toasts=[];ctx.toast=m=>toasts.push(m);ctx.applyChecklistConfig=()=>{};ctx.show=()=>{};ctx.activeView='capture';ctx.$=()=>({close(){},set onclick(f){}});ctx.modal=()=>{};ctx.esc=String;
vm.runInContext("outbox=mockOutbox;shelf=mockShelf;serverRequest=mockRequest;serverSession={user:'omar',canWrite:true};",ctx);
const entry={user:'omar',payload:{requestId:'aaaaaaaa-0000-4000-8000-000000000001',changes:[{bucket:'meta',key:'customImages',version:3,value:legacy}]},created:'2026-11-23T22:05:00Z'};
await vm.runInContext('shelve',ctx)(entry,'Apartado en este equipo para seguir capturando.');
await vm.runInContext('shelve',ctx)(entry,'otra vez');assert.equal(shelved.length,1,'apartar dos veces no duplica');
// Con otro envío pendiente no se reintenta (evita duplicar o desordenar).
pending={user:'omar',payload:{requestId:'bbbbbbbb-0000-4000-8000-000000000002',changes:[]}};
await vm.runInContext("retryShelved('aaaaaaaa-0000-4000-8000-000000000001')",ctx);assert.match(toasts.at(-1),/Primero envía o aparta/);assert.equal(shelved.length,1);pending=null;
// Falla de red: queda como pendiente (no se pierde), ya no en apartados.
answer='network';await vm.runInContext("retryShelved('aaaaaaaa-0000-4000-8000-000000000001')",ctx);assert.equal(pending.payload.requestId,entry.payload.requestId);assert.equal(shelved.length,0);
// Rechazo por regla: regresa a apartados con su motivo, la bandeja queda libre.
answer='409';await vm.runInContext('sendServerPending()',ctx).catch(()=>{});assert.equal(pending,null);assert.equal(shelved.length,1);assert.match(shelved[0].reason,/Otro equipo/);
// Servidor sano: confirma, se limpia todo, mismo identificador en todos los intentos.
answer='ok';await vm.runInContext("retryShelved('aaaaaaaa-0000-4000-8000-000000000001')",ctx);assert.equal(pending,null);assert.equal(shelved.length,0);assert.equal(toasts.at(-1),'El servidor confirmó el guardado.');
assert(posted.every(id=>id===entry.payload.requestId));
// Otra cuenta no puede reintentar un envío ajeno.
shelved=[{...entry,user:'sergio'}];await vm.runInContext("retryShelved('aaaaaaaa-0000-4000-8000-000000000001')",ctx);assert.match(toasts.at(-1),/cuenta sergio/);assert.equal(shelved.length,1);assert.equal(pending,null);
console.log('PASS: envíos apartados — sin duplicar, reintento con el mismo identificador, red/regla sin pérdida, cuenta propia, libera la captura al confirmar.');
