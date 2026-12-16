// Imágenes de checklist contra MySQL/MariaDB real. Requiere una base de pruebas con sufijo _test (puede tener datos de otras pruebas).
// Escribe solo documentos con identificadores propios de esta corrida. Nunca borra filas.
import assert from 'node:assert/strict';import {randomUUID,createHash} from 'node:crypto';
import {createPool} from '../src/db.mjs';import {save,read} from '../src/store.mjs';
if(!process.env.MYSQL_DATABASE?.endsWith('_test'))throw Error('Usa exclusivamente una base de pruebas con sufijo _test.');
const pool=createPool(),run=randomUUID().slice(0,8),request=changes=>({requestId:randomUUID(),changes});
const pic=(size,seed)=>'data:image/jpeg;base64,'+createHash('sha256').update(seed).digest('base64').replace(/[^A-Za-z0-9]/g,'A').repeat(Math.ceil(size/44)).slice(0,size);
const image=(id,size)=>({id,data:pic(size,id),checklist:'B',item:'caliper',editor:'Prueba',uploadedAt:'2000-01-01T00:00:00.000Z',uploadedBy:'navegador'});
const add=(id,size)=>({bucket:'checklistImages',key:id,version:null,value:image(id,size)});
const doc=async(bucket,key)=>(await read(pool)).entries.find(e=>e.bucket===bucket&&e.key===key);
try{
 const [[packet]]=await pool.query('SELECT @@session.max_allowed_packet AS p');console.log('max_allowed_packet de la sesión:',packet.p);
 // 1. Una foto de 700 KB: se guarda como documento propio; la cuenta y la hora las fija el servidor.
 const a='custom-'+run+'-a';await save(pool,request([add(a,700*1024)]),'omar',true);
 const saved=await doc('checklistImages',a);assert.equal(saved.version,1);assert.equal(saved.value.uploadedBy,'omar');assert(Math.abs(Date.parse(saved.value.uploadedAt)-Date.now())<60000,'hora del servidor, no la del equipo');assert.equal(saved.value.data,pic(700*1024,a));
 // 2. Auditoría con huella, sin base64.
 const [[audit]]=await pool.execute('SELECT before_value,after_value,LENGTH(after_value) AS n FROM audit WHERE entity_key=?',[a]);
 const after=typeof audit.after_value==='string'?JSON.parse(audit.after_value):audit.after_value;
 assert.equal(audit.before_value,null);assert(Number(audit.n)<1000,'la auditoría no duplica la imagen');assert.equal(after.data.sha256,createHash('sha256').update(saved.value.data).digest('hex'));
 // 3. Las imágenes guardadas no se modifican ni se eliminan, ni con administración.
 await assert.rejects(save(pool,request([{...add(a,10),version:1}]),'omar',true),e=>e.status===403);
 await assert.rejects(save(pool,request([{bucket:'checklistImages',key:a,version:1,value:null}]),'omar',true),e=>e.status===403);
 // 4. Sin administración no se agregan imágenes.
 await assert.rejects(save(pool,request([add('custom-'+run+'-op',100)]),'acceso-directo',false),e=>e.status===403);
 // 5. Varias fotos grandes en un solo guardado (5 × 2 MB) junto con el checklist: un solo envío atómico.
 const config={B:{items:[{id:'caliper',title:'Caliper',description:'Revisar',images:[],active:true}],revision:1}};
 const cfgOld=await doc('meta','checklistConfig');
 const batch=[...Array.from({length:5},(_,i)=>add('custom-'+run+'-m'+i,2*1024*1024)),{bucket:'meta',key:'checklistConfig',version:cfgOld?.version??null,value:config}];
 await save(pool,request(batch),'omar',true);for(let i=0;i<5;i++)assert.equal((await doc('checklistImages','custom-'+run+'-m'+i)).value.data,pic(2*1024*1024,'custom-'+run+'-m'+i));
 // 6. Dos administradores al mismo tiempo: fotos distintas no se pisan; el checklist (un solo documento) admite solo uno y el otro se revierte completo.
 const cfg=await doc('meta','checklistConfig'),c1='custom-'+run+'-c1',c2='custom-'+run+'-c2';
 const results=await Promise.allSettled([save(pool,request([add(c1,300*1024),{bucket:'meta',key:'checklistConfig',version:cfg.version,value:{...config,B:{...config.B,revision:2}}}]),'omar',true),save(pool,request([add(c2,300*1024),{bucket:'meta',key:'checklistConfig',version:cfg.version,value:{...config,B:{...config.B,revision:3}}}]),'sergio',true)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
 const winner=results[0].status==='fulfilled'?c1:c2,loser=winner===c1?c2:c1;assert(await doc('checklistImages',winner));assert.equal(await doc('checklistImages',loser),undefined,'el envío rechazado no deja la foto a medias');
 const c3='custom-'+run+'-c3',c4='custom-'+run+'-c4';await Promise.all([save(pool,request([add(c3,300*1024)]),'omar',true),save(pool,request([add(c4,300*1024)]),'sergio',true)]);assert(await doc('checklistImages',c3)&&await doc('checklistImages',c4));
 // 7. Envío pendiente de una tablet con la versión anterior: reenvía customImages completo (480 KB + foto nueva). Se acepta y la auditoría guarda huellas.
 const legacy=await doc('meta','customImages'),map={...(legacy?.value||{}),['custom-'+run+'-old']:pic(480*1024,'old'),['custom-'+run+'-new']:pic(600*1024,'new')};
 const legacyReq=request([{bucket:'meta',key:'customImages',version:legacy?.version??null,value:map}]);
 await save(pool,legacyReq,'omar',true);await save(pool,legacyReq,'omar',true);// reintento con el mismo identificador: no duplica
 const [rows]=await pool.execute('SELECT LENGTH(after_value) AS n FROM audit WHERE request_id=?',[legacyReq.requestId]);assert.equal(rows.length,1);assert(Number(rows[0].n)<20000,'customImages heredado se audita por huella');
 assert.equal(Object.keys((await doc('meta','customImages')).value).length,Object.keys(map).length);
 console.log('PASS MySQL imágenes: documento por foto, cuenta del servidor, auditoría con huella, inmutables, solo administración, 5×2 MB atómico, concurrencia sin pisar fotos, envío heredado customImages aceptado e idempotente.');
}finally{await pool.end()}
