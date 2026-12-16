let serverEntries=[],serverBaseline=null,serverSession=null,serverOutbox=null,serverBusy=false,serverClockOffset=0;const serverUuid=()=>{if(crypto.randomUUID)return crypto.randomUUID();const b=crypto.getRandomValues(new Uint8Array(16));b[6]=b[6]&15|64;b[8]=b[8]&63|128;const h=[...b].map(x=>x.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20)};
const apiURL=path=>new URL('api/'+path,location.href.endsWith('/')?location.href:new URL('.',location.href));
async function serverRequest(path,options={}){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),45000);
 try{let response=await fetch(apiURL(path),{credentials:'same-origin',cache:'no-store',...options,signal:controller.signal});let serverDate=Date.parse(response.headers.get('Date'));if(Number.isFinite(serverDate))serverClockOffset=serverDate-Date.now(); // El turno se calcula con la hora del servidor, no con el reloj del equipo.
 let data=await response.json().catch(()=>({}));if(!response.ok){let error=Error(data.error||(response.status===401?'Actualiza la conexión al servidor.':'No se pudo completar la operación en el servidor.'));error.status=response.status;if(response.status===401&&path!=='login')serverLogin();throw error}return data}
 catch(error){if(error.status)throw error;throw Error('No se pudo confirmar la conexión. Conserva la captura o reintenta el envío pendiente.')}finally{clearTimeout(timer)}
}
async function serverOpen(){
 if(location.protocol==='file:')throw Error('Esta versión requiere abrir la dirección HTTPS del servidor. No guarda registros al abrir el archivo directamente.');
 serverSession=await serverRequest('session');
 const directory=await serverRequest('employees');for(const key of Object.keys(ASSOCIATE_DIRECTORY))delete ASSOCIATE_DIRECTORY[key];Object.assign(ASSOCIATE_DIRECTORY,directory.employees);
 serverOutbox=await new Promise((resolve,reject)=>{let request=indexedDB.open('checklist-server-outbox-v1',1);request.onupgradeneeded=()=>request.result.createObjectStore('pending');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(Error('No se pudo preparar la recuperación de envíos. Habilita el almacenamiento del navegador.'))});
 return null;
}
function outbox(write,value){return outboxAt(location.origin,write,value)}
// Envíos apartados: los que el servidor rechazó por una regla o que alguien apartó para seguir capturando.
// Se conservan en este equipo (misma base IndexedDB) hasta que una persona los descarte.
function shelf(write,value){return outboxAt(location.origin+'#apartados',write,value)}
async function shelve(entry,reason){const list=(await shelf(false))||[];if(!list.some(x=>x.payload?.requestId===entry.payload.requestId))list.push({...entry,reason:String(reason||''),shelvedAt:new Date().toISOString()});await shelf(true,list)}
function outboxAt(slot,write,value){return new Promise((resolve,reject)=>{const tx=serverOutbox.transaction('pending',write?'readwrite':'readonly'),store=tx.objectStore('pending');let req=write?(value===null?store.delete(slot):store.put(value,slot)):store.get(slot);let result;req.onsuccess=()=>{result=req.result};tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(Error('No se pudo conservar el envío en este equipo. No se envió la captura.'));tx.onabort=tx.onerror})}
async function serverRead(){let snapshot=await serverRequest('state');serverEntries=snapshot.entries;serverBaseline=stateFromEntries(serverEntries);return structuredClone(serverBaseline)}
async function serverCommit(next){
 if(serverBusy)throw Error('Hay un envío en curso. Espera a que termine.');
 if(!serverSession?.canWrite)throw Error('Tu cuenta no tiene permiso de captura.');
 serverBusy=true;
 try{const changes=diffState(serverBaseline,next,serverEntries),prior=await outbox(false);if(prior){await sendPendingFirst();if(changes.some(op=>prior.payload.changes.some(p=>p.bucket===op.bucket&&p.key===op.key)))throw Error('Se guardó primero el envío pendiente de este equipo, que modificaba el mismo registro. Revisa los datos actualizados y vuelve a guardar tu cambio.')}if(!changes.length)return;const payload={requestId:serverUuid(),changes};await outbox(true,{user:serverSession.user,payload,created:new Date().toISOString()});await sendServerPending()}
 finally{serverBusy=false;await drawServerStatus()}
}
// Un envío pendiente de este equipo se reintenta solo antes de guardar el siguiente. Si el servidor lo rechaza por una regla,
// queda en «Envíos apartados» y la captura nueva continúa; si no se pudo enviar (red, otra cuenta), se avisa y no se guarda.
async function sendPendingFirst(){try{await sendServerPending()}catch(error){if(await outbox(false))throw Error('Existe un envío pendiente que aún no se pudo enviar: '+error.message+' Usa «Reintentar envío», o «Revisar pendiente» para apartarlo sin perderlo.')}}
// Al abrir la página con la misma cuenta, el envío pendiente se reintenta sin esperar a que alguien toque «Reintentar envío».
async function autoRetryPending(){let pending=null;try{pending=await outbox(false)}catch{}if(!pending||serverBusy||pending.user!==serverSession?.user)return;if(pending.payload.changes.some(op=>op.bucket==='bevelRecords'||op.bucket==='meta'&&op.key==='bevelCatalog'))return;serverBusy=true;try{await sendServerPending();applyChecklistConfig();show(activeView);toast('Se envió el registro pendiente de este equipo. El servidor confirmó el guardado.')}catch(e){toast('Envío pendiente: '+e.message)}finally{serverBusy=false;await drawServerStatus()}}
async function sendServerPending(){
 const pending=await outbox(false);if(!pending)return;
 serverSession=await serverRequest('session');if(pending.user!==serverSession.user)throw Error('El envío pendiente pertenece a otra cuenta del sistema. Debe reintentarlo la misma cuenta.');
 const parameters=pending.payload.changes.filter(op=>op.bucket==='bevelRecords'||op.bucket==='meta'&&op.key==='bevelCatalog');
 if(parameters.length){await ensureParameterSaveAccess('parameters');if(parameters.some(op=>op.bucket==='meta'||op.version!==null&&op.value!==null))await ensureParameterSaveAccess('admin');}
 try{await serverRequest('changes',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-TOKEN':serverSession.csrf},body:JSON.stringify(pending.payload)})}
 catch(error){
  // Rechazo por una regla del servidor (no por la red): no se guardó nada y reintentar daría el mismo error.
  // El envío se aparta (se conserva en este equipo, no se borra) para no bloquear la captura; la captura sigue en pantalla.
  if([400,409,413,415].includes(error.status)||error.status===403&&!/La sesión cambió/.test(error.message)){await shelve(pending,error.message);await outbox(true,null);try{state=await serverRead()}catch{}error.message+=' Se conservó una copia en «Envíos apartados» de este equipo.'}
  throw error;
 }
 // Keep the outbox until the fresh snapshot is fetched. A retry uses the same ID.
 const fresh=await serverRead();state=fresh;await outbox(true,null);
}
async function drawServerStatus(){let el=document.getElementById('serverStatus');if(!el)return;let pending=await outbox(false),shelved=[];try{shelved=(await shelf(false))||[]}catch{}el.innerHTML=`<span>Servidor · ${serverSession?.direct?'Acceso directo · Captura':`${esc(serverSession?.displayName||'')} (${esc(serverSession?.user||'')}) · ${({admin:'Administrador de mantenimiento',supervisor:'Supervisor'})[serverSession?.role]||'Operador'}`} ${pending?'· Envío pendiente':''}${shelved.length?' · '+shelved.length+(shelved.length===1?' envío apartado':' envíos apartados'):''}</span><div class="actions"><button type="button" id="serverRefresh">Actualizar datos</button>${serverSession?.direct?'<button type="button" id="serverSignIn">Iniciar sesión</button>':'<button type="button" id="serverPassword">Cambiar contraseña</button><button type="button" id="serverLogout">Cerrar sesión</button>'}${pending?'<button type="button" class="primary" id="serverRetry">Reintentar envío</button><button type="button" id="serverReview">Revisar pendiente</button>':''}${shelved.length?'<button type="button" id="serverShelf">Envíos apartados ('+shelved.length+')</button>':''}</div>`;
 // La cuenta también se muestra al pie del menú lateral, que queda a la vista aunque la captura se desplace.
 let account=document.getElementById('sidebarAccount');if(account)account.innerHTML=serverSession?.direct?'<strong>Acceso directo</strong><span>Captura sin sesión</span><button type="button" id="sidebarSignIn">Iniciar sesión</button>':`<strong>${esc(serverSession?.displayName||'')}</strong><span>${esc(serverSession?.user||'')} · ${({admin:'Administrador de mantenimiento',supervisor:'Supervisor'})[serverSession?.role]||'Operador'}</span><button type="button" id="sidebarLogout">Cerrar sesión</button>`;
 if(serverSession?.direct){$('serverSignIn').onclick=()=>serverLogin(true);if(account)$('sidebarSignIn').onclick=()=>serverLogin(true)}
 else{$('serverPassword').onclick=()=>changeUserPassword(serverSession.user);$('serverLogout').onclick=serverLogout;if(account)$('sidebarLogout').onclick=serverLogout}
 $('serverRefresh').onclick=()=>modal('Actualizar datos','<p>Se recargarán los registros del servidor. Los campos que aún no hayas guardado se perderán.</p><button id="serverRefreshConfirm" class="primary">Actualizar</button>')||null;
 const originalRefresh=$('serverRefresh').onclick;$('serverRefresh').onclick=()=>{originalRefresh();$('serverRefreshConfirm').onclick=()=>location.reload()};
 if(pending){$('serverRetry').onclick=async()=>{if(serverBusy)return;serverBusy=true;try{await sendServerPending();applyChecklistConfig();show(activeView);toast('El servidor confirmó el guardado.')}catch(e){toast(e.message)}finally{serverBusy=false;await drawServerStatus()}};
 $('serverReview').onclick=()=>{modal('Envío pendiente',`<p>Este equipo tiene un envío que el servidor aún no confirma (${esc(pendingSummary(pending))}). Primero usa «Reintentar envío». Si no se puede enviar, apártalo: se conserva en este equipo en «Envíos apartados» y la captura queda libre.</p><div class="actions"><button id="serverExportPending">Descargar copia del envío</button><button id="serverRemovePending" class="danger">Apartar y seguir capturando</button></div>`);$('serverExportPending').onclick=()=>download('envio-pendiente-'+pending.payload.requestId+'.json',JSON.stringify(pending),'application/json');$('serverRemovePending').onclick=()=>{modal('Apartar envío','<p>El envío se aparta y se conserva en este equipo; no se borra ni se elimina nada del servidor. Podrás reintentarlo o descargarlo desde «Envíos apartados».</p><button id="serverRemoveConfirm" class="danger">Apartar y recargar</button>');$('serverRemoveConfirm').onclick=async()=>{if(serverBusy)return;serverBusy=true;try{const current=await outbox(false);if(current){await shelve(current,'Apartado en este equipo para seguir capturando.');await outbox(true,null)}location.reload()}catch(e){toast(e.message)}finally{serverBusy=false}}}}}
 if(shelved.length)$('serverShelf').onclick=openShelf;
}
function pendingSummary(p){const names={records:'recepción',incidents:'incidencia',assignments:'asignación',gapReviews:'aviso de revisión',skillExams:'examen',checklistConfig:'puntos del checklist',checklistChanges:'historial del checklist',customImages:'imágenes del checklist',checklistImages:'imagen del checklist',bevelRecords:'parámetros',bevelCatalog:'catálogo de parámetros'},changes=p?.payload?.changes||[];return changes.length+(changes.length===1?' cambio':' cambios')+': '+[...new Set(changes.map(c=>names[c.bucket==='meta'?c.key:c.bucket]||c.bucket))].join(', ')+(p?.created?' · '+new Date(p.created).toLocaleString('es-MX'):'')}
// Envíos apartados: descargar, reintentar (mismo identificador; el servidor no lo duplica) o descartar con confirmación.
async function openShelf(){const list=(await shelf(false))||[],save=x=>download('envio-apartado-'+x.payload.requestId+'.json',JSON.stringify(x),'application/json');
 modal('Envíos apartados',`<p>Envíos que el servidor no aceptó o que se apartaron en este equipo. Se conservan aquí hasta que los descartes.</p>${list.map((x,i)=>`<section class="card"><p><strong>${esc(pendingSummary(x))}</strong><br><small>Cuenta: ${esc(x.user||'')} · Motivo: ${esc(x.reason||'')}</small></p><div class="actions"><button type="button" data-shelf-export="${i}">Descargar copia</button><button type="button" class="primary" data-shelf-retry="${i}">Reintentar</button><button type="button" class="danger" data-shelf-drop="${i}">Descartar</button></div></section>`).join('')||'<p>No hay envíos apartados.</p>'}`);
 document.querySelectorAll('[data-shelf-export]').forEach(b=>b.onclick=()=>save(list[b.dataset.shelfExport]));
 document.querySelectorAll('[data-shelf-retry]').forEach(b=>b.onclick=()=>retryShelved(list[b.dataset.shelfRetry].payload.requestId));
 document.querySelectorAll('[data-shelf-drop]').forEach(b=>b.onclick=()=>{const x=list[b.dataset.shelfDrop];modal('Descartar envío apartado','<p>Se borrará de este equipo el envío ('+esc(pendingSummary(x))+'). No cambia nada en el servidor. Descarga antes una copia si la necesitas.</p><div class="actions"><button type="button" id="shelfDropExport">Descargar copia</button><button type="button" class="danger" id="shelfDropConfirm">Descartar</button></div>');$('shelfDropExport').onclick=()=>save(x);$('shelfDropConfirm').onclick=async()=>{await shelf(true,((await shelf(false))||[]).filter(y=>y.payload.requestId!==x.payload.requestId));$('modal').close();await drawServerStatus()}});
}
async function retryShelved(requestId){if(serverBusy)return;serverBusy=true;
 try{if(await outbox(false))throw Error('Primero envía o aparta el envío pendiente.');const list=(await shelf(false))||[],entry=list.find(x=>x.payload.requestId===requestId);if(!entry)return;
  serverSession=await serverRequest('session');if(entry.user!==serverSession.user)throw Error('Este envío pertenece a la cuenta '+entry.user+'. Debe reintentarlo esa misma cuenta.');
  // Primero vuelve a la bandeja de salida y después sale de apartados: nunca queda sin copia.
  const {reason,shelvedAt,...pending}=entry;await outbox(true,pending);await shelf(true,list.filter(x=>x.payload.requestId!==requestId));
  await sendServerPending();applyChecklistConfig();show(activeView);$('modal').close();toast('El servidor confirmó el guardado.')}
 catch(e){toast(e.message)}finally{serverBusy=false;await drawServerStatus()}}
// Cerrar sesión deja la pantalla en acceso directo (captura sin sesión).
function serverLogout(){modal('Cerrar sesión','<p>Los campos que aún no hayas guardado se perderán. La pantalla quedará en acceso directo para captura.</p><button id="serverLogoutConfirm" class="primary">Cerrar sesión</button>');$('serverLogoutConfirm').onclick=async()=>{try{await serverRequest('logout',{method:'POST',headers:{'X-CSRF-TOKEN':serverSession.csrf}})}catch(e){if(e.status!==401){toast(e.message);return}}location.reload()}}
function installServerControls(){let main=document.querySelector('.main'),sidebar=document.querySelector('.moduleSidebar');if(!document.getElementById('serverStatus'))main.insertAdjacentHTML('afterbegin','<section class="card" id="serverStatus" aria-live="polite"></section>');if(sidebar&&!document.getElementById('sidebarAccount'))sidebar.insertAdjacentHTML('beforeend','<div class="moduleAccount" id="sidebarAccount" aria-live="polite"></div>');drawServerStatus().catch(e=>toast(e.message))}
async function serverInit(){try{await serverOpen();state=await serverRead();applyChecklistConfig();show('capture');installServerControls();autoRetryPending();if(serverSession.direct&&location.hash==='#restablecer')serverLogin(true)}catch(error){if(error.status===401)return;$('view').innerHTML='<section class="card"><h2>No se inició la conexión al servidor</h2><p>'+esc(error.message)+'</p><p>No se guardarán registros hasta restablecer la conexión.</p><button onclick="location.reload()">Reintentar</button></section>'}}
// El acceso administrativo depende del rol de la cuenta; el servidor lo comprueba de nuevo en cada operación.
function serverAccess(action,callback){
 if(serverSession?.isAdmin===true)return callback('server-authorized');
 toast((action?action+': ':'')+'esta función requiere una cuenta de administrador de mantenimiento.');
}
// Presentación «Koide Systems» al iniciar sesión; los datos cargan detrás. Clic o cualquier tecla la omite.
function playIntro(){
 if(document.getElementById('koideIntro'))return;const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
 document.body.insertAdjacentHTML('beforeend','<div id="koideIntro" role="img" aria-label="Koide Systems"><div class="kiStage"><div class="kiWord">KOIDE</div><div class="kiLine"><i></i></div><div class="kiSub">SYSTEMS</div></div></div>');
 const el=document.getElementById('koideIntro');let done=false;
 const end=()=>{if(done)return;done=true;removeEventListener('keydown',end);el.classList.add('kiOut');setTimeout(()=>el.remove(),reduce?0:800)};
 el.onclick=end;addEventListener('keydown',end);setTimeout(end,reduce?500:3100);
}
// Inicio de sesión y restablecimiento con PIN. Sin sesión la captura queda abierta (acceso directo); se inicia sesión
// con «Iniciar sesión» (voluntary) para parámetros o administración. También aparece si la sesión vence a media captura:
// la página no se recarga y la captura se conserva.
let serverLoginOpen=false;
function serverLogin(voluntary=false){
 if(serverLoginOpen)return;serverLoginOpen=true;const previous=!voluntary&&serverBaseline&&!serverSession?.direct?serverSession?.user:null;
 document.body.insertAdjacentHTML('beforeend','<dialog id="loginDialog" aria-labelledby="loginTitle"><form id="loginForm" novalidate></form></dialog>');
 const dialog=$('loginDialog'),form=$('loginForm'),post=(path,data)=>serverRequest(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
 let reset=!previous&&location.hash==='#restablecer';
 function draw(notice='',username=previous||''){
  const action=reset?'Guardar contraseña':'Iniciar sesión';
  form.innerHTML=`<p id="loginBrand">Sistema de Producción · Control de recepción</p><h2 id="loginTitle">${reset?'Restablecer contraseña':'Iniciar sesión'}</h2><p id="loginNotice" role="status"></p><label>Usuario<input id="loginUser" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required></label>${reset?'<label>PIN de restablecimiento<input id="loginPin" type="password" inputmode="numeric" autocomplete="off" maxlength="32" required></label><label>Contraseña nueva<input id="loginPassword" type="password" autocomplete="new-password" maxlength="256" required><small>Mínimo 8 caracteres.</small></label><label>Confirmar contraseña<input id="loginConfirm" type="password" autocomplete="new-password" maxlength="256" required></label>':'<label>Contraseña<input id="loginPassword" type="password" autocomplete="current-password" maxlength="256" required></label>'}<p id="loginError" class="dangertext" role="alert"></p><button class="primary" id="loginSubmit">${action}</button><button type="button" id="loginSwitch">${reset?'Volver a iniciar sesión':'Restablecer contraseña con PIN'}</button><button type="button" id="loginDirect">${voluntary?'Cancelar':'Continuar sin sesión (solo captura)'}</button>`;
  $('loginNotice').textContent=notice;$('loginUser').value=username;$('loginSwitch').onclick=()=>{reset=!reset;draw('',$('loginUser').value)};
  $('loginDirect').onclick=()=>{if(!voluntary)return location.reload();serverLoginOpen=false;dialog.close();dialog.remove();if(location.hash==='#restablecer')history.replaceState(null,'',location.pathname)};
  if(dialog.open)(username&&!reset?$('loginPassword'):$('loginUser')).focus();
 }
 draw(previous?'Tu sesión venció. Inicia sesión de nuevo para continuar; lo que capturaste se conserva. Si continúas sin sesión, la página se recarga y se pierde lo no guardado.':voluntary?'Para Actualización de parámetros o Administración. La captura no requiere sesión. Los campos sin guardar se perderán al entrar.':'');
 dialog.addEventListener('cancel',e=>e.preventDefault());dialog.addEventListener('close',()=>{if(serverLoginOpen)dialog.showModal()});
 dialog.showModal();(previous?$('loginPassword'):$('loginUser')).focus();
 form.onsubmit=async event=>{event.preventDefault();
  const user=$('loginUser'),password=$('loginPassword'),message=$('loginError'),button=$('loginSubmit'),label=button.textContent,username=user.value.trim();
  const fail=(text,field)=>{message.textContent=text;field.focus()};
  if(reset){
   if(!username)return fail('Escribe tu usuario.',user);if(!$('loginPin').value)return fail('Escribe el PIN de restablecimiento.',$('loginPin'));
   if(password.value.length<8)return fail('La contraseña nueva debe tener al menos 8 caracteres.',password);if(password.value!==$('loginConfirm').value)return fail('Las contraseñas no coinciden.',$('loginConfirm'));
  }else if(!username||!password.value)return fail('Escribe tu usuario y tu contraseña.',username?password:user);
  button.disabled=true;button.textContent=reset?'Guardando…':'Ingresando…';message.textContent='';
  try{
   if(reset){await post('password/reset',{username,pin:$('loginPin').value,password:password.value});reset=false;draw('Contraseña guardada. Inicia sesión con la contraseña nueva.',username);return}
   const opened=await post('login',{username,password:password.value});
   // Otra cuenta en la misma pantalla: recargar para no mezclar datos ni permisos de la sesión anterior.
   if(previous&&opened.user!==previous){location.reload();return}
   serverSession=opened;serverLoginOpen=false;dialog.close();dialog.remove();if(location.hash==='#restablecer')history.replaceState(null,'',location.pathname);
   if(previous)await drawServerStatus();else{playIntro();await serverInit()}}
  catch(error){message.textContent=error.message;if(!reset){password.value='';password.focus()}}
  finally{if(button.isConnected){button.disabled=false;button.textContent=label}}
 };
}

