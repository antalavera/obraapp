/* DRIVE FIX — Solo reemplaza el onclick del boton Conectar */

function fixConnectButton() {
  var connectBtn = null;
  document.querySelectorAll('button').forEach(function(b) {
    if (b.textContent.includes('Conectar con Google')) connectBtn = b;
  });
  if (!connectBtn || connectBtn.dataset.fixed) return;
  connectBtn.dataset.fixed = '1';

  // Cargar Client ID y Client Secret desde el JSON que se descarga de Google Cloud (client_secret_….json),
  // para no tener que teclearlos. El archivo se lee en el dispositivo; no se envía a ningún sitio.
  if (!document.getElementById('drv-json-btn')) {
    var jsonBtn = document.createElement('button');
    jsonBtn.id = 'drv-json-btn';
    jsonBtn.type = 'button';
    jsonBtn.className = 'btn btn-secondary';
    jsonBtn.textContent = '📄 Cargar credenciales (JSON de Google)';
    var jsonInp = document.createElement('input');
    jsonInp.type = 'file'; jsonInp.accept = '.json,application/json'; jsonInp.style.display = 'none';
    jsonBtn.onclick = function() { jsonInp.value = ''; jsonInp.click(); };
    jsonInp.onchange = function() {
      var f = jsonInp.files && jsonInp.files[0]; if (!f) return;
      var rd = new FileReader();
      rd.onload = function() {
        try {
          var txt = String(rd.result);
          var end = txt.lastIndexOf('}}');                      // tolera notas añadidas a mano al final del archivo
          var o = JSON.parse(end > 0 ? txt.slice(0, end + 2) : txt);
          var c = o.web || o.installed;
          if (!c || !c.client_id || !c.client_secret) throw new Error('el archivo no contiene client_id y client_secret');
          var isPC = !!(window.electronAPI && window.electronAPI.isElectron);
          if (isPC && o.web)        { if (!confirm('Este JSON es del cliente WEB (móvil y Surface). En el PC se usa el de tipo escritorio. ¿Cargarlo igualmente?')) return; }
          if (!isPC && o.installed) { if (!confirm('Este JSON es del cliente de ESCRITORIO (PC). En móvil y Surface se usa el de tipo web. ¿Cargarlo igualmente?')) return; }
          var i1 = document.getElementById('drive-client-id');
          var i2 = document.getElementById('drv-client-secret') || document.getElementById('drive-client-secret');
          if (i1) i1.value = c.client_id;
          if (i2) i2.value = c.client_secret;
          localStorage.setItem('drive_client_id', c.client_id);
          localStorage.setItem('drive_client_secret', c.client_secret);
          Toast.show('Credenciales cargadas (' + (o.web ? 'cliente web' : 'cliente de escritorio') + '). Pulsa «Conectar con Google».', 'success');
        } catch (e) { Toast.show('No se pudo leer el JSON: ' + e.message, 'error'); }
      };
      rd.readAsText(f);
    };
    connectBtn.parentNode.insertBefore(jsonBtn, connectBtn);
    connectBtn.parentNode.appendChild(jsonInp);
  }
  connectBtn.onclick = function() {
    var id = (document.getElementById('drive-client-id')?.value || '').trim();
    var sc = (document.getElementById('drv-client-secret')?.value ||
              document.getElementById('drive-client-secret')?.value || '').trim();
    DriveCore.connect(id, sc).catch(function(e) { Toast.show(e.message, 'error'); });
  };
}

function showDriveStatus() {
  var email = localStorage.getItem('drive_user_email');
  var connected = typeof DriveCore !== 'undefined' && DriveCore.isConnected;   // mismo criterio que el motor de sincronización

  // Buscar el panel de Drive (el div.card que contiene drive-client-id)
  var clientIdInput = document.getElementById('drive-client-id');
  if (!clientIdInput) return;
  var card = clientIdInput.closest('.card') || clientIdInput.closest('[class*="card"]');
  if (!card) return;

  // Eliminar estado anterior si existe
  var old = card.querySelector('#drv-connection-status');
  if (old) old.remove();

  // Crear nuevo indicador de estado
  var statusDiv = document.createElement('div');
  statusDiv.id = 'drv-connection-status';
  statusDiv.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:14px;'
    + 'padding:10px 12px;border-radius:8px;background:var(--surface2);font-size:13px;';

  if (connected) {
    statusDiv.innerHTML = '<div style="width:10px;height:10px;border-radius:50%;background:#22c55e;flex-shrink:0"></div>'
      + '<span style="color:#22c55e;font-weight:600">✓ Conectado como: ' + email + '</span>'
      + '<button onclick="Estudio.desconectarDrive()" style="margin-left:auto;padding:3px 10px;border-radius:6px;'
      + 'border:1px solid rgba(255,255,255,.15);background:transparent;color:var(--text3);font-size:11px;cursor:pointer">'
      + 'Desconectar</button>';
  } else {
    statusDiv.innerHTML = '<div style="width:10px;height:10px;border-radius:50%;background:var(--text3);flex-shrink:0"></div>'
      + '<span style="color:var(--text3)">No conectado</span>';
  }

  // Insertar al principio del card, después del título
  var title = card.querySelector('.section-title');
  if (title) title.after(statusDiv);
  else card.insertBefore(statusDiv, card.firstChild);

  // Mostrar/ocultar botones según estado
  var allBtns = card.querySelectorAll('button');
  allBtns.forEach(function(b) {
    var txt = b.textContent.trim();
    if (txt.includes('Conectar con Google')) {
      b.style.display = connected ? 'none' : '';
    }
    if (txt.includes('Guardar credenciales')) {
      b.style.display = connected ? 'none' : '';
    }
    if (txt.includes('Desconectar')) {
      b.style.display = connected ? '' : 'none';
    }
  });

  // Ocultar/mostrar campos de credenciales si ya conectado
  var inputs = card.querySelectorAll('input[type="password"], input[id="drive-client-id"]');
  inputs.forEach(function(inp) {
    var group = inp.closest('.form-group') || inp.parentNode;
    if (group) group.style.display = connected ? 'none' : '';
  });
  var hints = card.querySelectorAll('details');
  hints.forEach(function(d) { d.style.display = connected ? 'none' : ''; });
}

// Observer para detectar cuando aparece el perfil
var _dObs = new MutationObserver(function() {
  var t = document.getElementById('topbar-title');
  if (t && t.textContent.includes('Perfil')) {
    setTimeout(fixConnectButton, 400);
    setTimeout(showDriveStatus, 500);
  }
});
document.addEventListener('DOMContentLoaded', function() {
  _dObs.observe(document.body, { childList: true, subtree: true });

  // El código OAuth pendiente lo procesa DriveCore.init()
});

/* ── Panel de diagnóstico y limpieza de datos ── */
async function addDiagPanel(card) {
  var existing = document.getElementById('diag-panel');
  if (existing) { existing.remove(); return; }

  var projects = await DB.getAll('projects').catch(function(){return [];});
  var events   = await DB.getAll('events').catch(function(){return [];});
  var pIds     = new Set(projects.map(function(p){return p.id;}));
  var orphans  = events.filter(function(e){return e.projectId && !pIds.has(e.projectId);});

  var panel = document.createElement('div');
  panel.id  = 'diag-panel';
  panel.style.cssText = 'margin-top:10px;border:1px solid var(--border);border-radius:8px;overflow:hidden;font-size:12px';

  // Header
  var hdr = document.createElement('div');
  hdr.style.cssText = 'background:var(--surface2);padding:10px 14px;display:flex;justify-content:space-between;align-items:center';
  hdr.innerHTML = '<strong>📊 BD local: ' + projects.length + ' proyectos · ' + events.length + ' eventos · ' + orphans.length + ' huérfanos</strong>';
  var closeBtn = document.createElement('button');
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.textContent = '✕';
  closeBtn.onclick = function(){ panel.remove(); };
  hdr.appendChild(closeBtn);
  panel.appendChild(hdr);

  // List
  var list = document.createElement('div');
  list.style.cssText = 'max-height:350px;overflow-y:auto;padding:8px';

  if (projects.length === 0 && events.length === 0) {
    list.innerHTML = '<div style="color:var(--green);padding:10px">✅ Base de datos local vacía — no hay nada que subir a Drive</div>';
  }

  projects.forEach(function(p) {
    var evCount = events.filter(function(e){return e.projectId===p.id;}).length;
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--border)';
    var info = document.createElement('div');
    info.style.flex = '1';
    info.innerHTML = '<div style="color:var(--white);font-weight:600">🏗️ ' + (p.nombre||p.name||'Sin nombre') + '</div>' +
      '<div style="color:var(--text3)">ID: ' + p.id.slice(0,20) + '... · ' + evCount + ' eventos</div>';
    var del = document.createElement('button');
    del.className = 'btn btn-danger btn-sm';
    del.textContent = '🗑️ Borrar';
    del.style.fontSize = '11px';
    del.onclick = (function(pid){ return function(){ diagDeleteProject(pid); }; })(p.id);
    row.appendChild(info);
    row.appendChild(del);
    list.appendChild(row);
  });

  if (orphans.length > 0) {
    var orphanHdr = document.createElement('div');
    orphanHdr.style.cssText = 'padding:8px;background:rgba(200,48,42,.1);color:var(--red);font-weight:700';
    orphanHdr.textContent = '⚠️ Eventos huérfanos (proyecto ya no existe):';
    list.appendChild(orphanHdr);
    orphans.forEach(function(e) {
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--border)';
      var info = document.createElement('div');
      info.style.flex = '1';
      info.innerHTML = '<div style="color:var(--white)">📋 ' + (e.title||'Sin título') + ' · ' + (e.date||'') + '</div>' +
        '<div style="color:var(--text3)">proyectoId: ' + (e.projectId||'').slice(0,20) + '...</div>';
      var del = document.createElement('button');
      del.className = 'btn btn-danger btn-sm';
      del.textContent = '🗑️ Borrar';
      del.style.fontSize = '11px';
      del.onclick = (function(eid){ return function(){ diagDeleteEvent(eid); }; })(e.id);
      row.appendChild(info);
      row.appendChild(del);
      list.appendChild(row);
    });
  }
  panel.appendChild(list);

  // Footer actions
  var footer = document.createElement('div');
  footer.style.cssText = 'padding:10px;display:flex;gap:8px;flex-wrap:wrap;border-top:1px solid var(--border)';
  var btnAll = document.createElement('button');
  btnAll.className = 'btn btn-danger btn-sm';
  btnAll.textContent = '🗑️ BORRAR TODO (reset completo)';
  btnAll.onclick = diagDeleteAll;
  var btnOrph = document.createElement('button');
  btnOrph.className = 'btn btn-secondary btn-sm';
  btnOrph.textContent = '🧹 Borrar solo huérfanos';
  btnOrph.onclick = diagCleanOrphans;
  footer.appendChild(btnAll);
  footer.appendChild(btnOrph);
  panel.appendChild(footer);

  card.appendChild(panel);
}

window.diagDeleteProject = async function(id) {
  if (!confirm('Borrar este proyecto y sus eventos de la BD local?')) return;
  var evs = await DB.getAll('events').catch(function(){return [];});
  for (var ev of evs.filter(function(e){return e.projectId===id;})) {
    for (var s of ['media','audios','files','notes']) {
      var items = await DB.getAll(s,'eventId',ev.id).catch(function(){return [];});
      for (var item of items) await DB.delete(s,item.id).catch(function(){});
    }
    await DB.delete('events',ev.id).catch(function(){});
  }
  await DB.delete('projects',id).catch(function(){});
  Toast.show('Proyecto eliminado de BD local','success');
  document.getElementById('diag-panel')?.remove();
  if (typeof App !== 'undefined') App.navigate('projects');
};

window.diagDeleteEvent = async function(id) {
  if (!confirm('Borrar este evento de la BD local?')) return;
  for (var s of ['media','audios','files','notes']) {
    var items = await DB.getAll(s,'eventId',id).catch(function(){return [];});
    for (var item of items) await DB.delete(s,item.id).catch(function(){});
  }
  await DB.delete('events',id).catch(function(){});
  Toast.show('Evento eliminado','success');
  document.getElementById('diag-panel')?.remove();
};

window.diagDeleteAll = async function() {
  if (!confirm('BORRAR TODA la BD local? Se eliminan TODOS los proyectos, eventos, fotos y archivos. No se puede deshacer.')) return;
  if (!confirm('Segunda confirmacion: borrar todo?')) return;
  for (var store of ['projects','events','media','audios','files','notes','contacts']) {
    var items = await DB.getAll(store).catch(function(){return [];});
    for (var item of items) await DB.delete(store,item.id).catch(function(){});
  }
  Toast.show('Base de datos local reiniciada','success');
  document.getElementById('diag-panel')?.remove();
  if (typeof App !== 'undefined') App.navigate('dashboard');
};

window.diagCleanOrphans = async function() {
  var projects = await DB.getAll('projects').catch(function(){return [];});
  var pIds = new Set(projects.map(function(p){return p.id;}));
  var events = await DB.getAll('events').catch(function(){return [];});
  var count = 0;
  for (var ev of events) {
    if (ev.projectId && !pIds.has(ev.projectId)) {
      for (var s of ['media','audios','files','notes']) {
        var items = await DB.getAll(s,'eventId',ev.id).catch(function(){return [];});
        for (var item of items) await DB.delete(s,item.id).catch(function(){});
      }
      await DB.delete('events',ev.id).catch(function(){});
      count++;
    }
  }
  Toast.show('Limpieza: ' + count + ' eventos huerfanos eliminados','success');
  document.getElementById('diag-panel')?.remove();
};

/* ── Botones de sincronización separados ── *//* ── Botones de sincronización separados ── */
function addSyncButton() {
  if (document.getElementById('drv-sync-btn')) return;
  var clientIdInput = document.getElementById('drive-client-id');
  if (!clientIdInput) return;
  var card = clientIdInput.closest('.card') || clientIdInput.parentNode;
  if (!card) return;

  var wrap = document.createElement('div');
  wrap.id = 'drv-sync-wrap';
  wrap.style.cssText = 'margin-top:12px;display:grid;grid-template-columns:1fr 1fr;gap:8px';

  var btnSync = document.createElement('button');
  btnSync.id = 'drv-sync-btn';
  btnSync.className = 'btn btn-primary';
  btnSync.textContent = '🔄 Sincronizar ahora';
  btnSync.title = 'Fusiona este dispositivo con Drive: sube lo nuevo de aquí y baja lo nuevo de los demás';

  var btnBackup = document.createElement('button');
  btnBackup.id = 'drv-backup-btn';
  btnBackup.className = 'btn btn-secondary';
  btnBackup.textContent = '💾 Copia local (JSON)';
  btnBackup.title = 'Descarga TODOS los datos de este dispositivo (con fotos, audios y archivos) en un único fichero. No necesita Drive.';

  var log = document.createElement('div');
  log.id = 'drv-log';
  log.style.cssText = 'font-size:11px;font-family:monospace;color:var(--text3);max-height:220px;overflow-y:auto;background:var(--bg);padding:8px;border-radius:6px;grid-column:1/-1;display:none;white-space:pre-wrap';
  var addLog = function(msg) { log.style.display = ''; log.textContent += msg + '\n'; log.scrollTop = log.scrollHeight; };

  var lblDl = document.createElement('label');
  lblDl.style.cssText = 'grid-column:1/-1;font-size:12px;color:var(--text2);display:flex;gap:8px;align-items:center';
  var chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.checked = localStorage.getItem('sync3_download_blobs') !== '0';
  chk.onchange = function() { localStorage.setItem('sync3_download_blobs', chk.checked ? '1' : '0'); if (chk.checked) { DriveCore.recheckBlobs(); DriveCore.queue(500); } };
  lblDl.appendChild(chk);
  lblDl.appendChild(document.createTextNode('Descargar en este dispositivo las fotos, audios y archivos de los demás'));

  btnSync.onclick = async function() {
    if (!DriveCore.isConnected) { Toast.show('No conectado a Drive — pulsa Conectar primero', 'error'); return; }
    btnSync.disabled = true; btnSync.textContent = '⏳ Sincronizando…'; log.textContent = '';
    try {
      var r = await DriveCore.sync(addLog);
      if (r && r.skipped) Toast.show('Sincronización no iniciada: ' + r.skipped, 'error');
      else Toast.show('Sincronizado con Drive ✓', 'success');
    } catch(e) { Toast.show('Error de sincronización: ' + e.message, 'error'); }
    btnSync.textContent = '🔄 Sincronizar ahora'; btnSync.disabled = false;
  };

  btnBackup.onclick = async function() {
    btnBackup.disabled = true; btnBackup.textContent = '⏳ Generando…';
    try {
      var bytes = await DriveCore.exportBackup();
      Toast.show('Copia generada (' + (bytes / 1048576).toFixed(1) + ' MB) — revisa Descargas', 'success');
    } catch(e) { Toast.show('Error al generar la copia: ' + e.message, 'error'); }
    btnBackup.textContent = '💾 Copia local (JSON)'; btnBackup.disabled = false;
  };

  wrap.appendChild(btnSync);
  wrap.appendChild(btnBackup);
  wrap.appendChild(lblDl);
  wrap.appendChild(log);
  card.appendChild(wrap);

  var btnClean = document.createElement('button');
  btnClean.className = 'btn btn-ghost';
  btnClean.style.cssText = 'margin-top:6px;width:100%;font-size:12px;color:var(--text3)';
  btnClean.textContent = '🧹 Limpiar datos huérfanos';
  btnClean.title = 'Elimina eventos vinculados a proyectos que ya no existen';
  btnClean.onclick = async function() {
    if (typeof ObraAppDiag !== 'undefined') {
      await ObraAppDiag.limpiarHuerfanos();
      if (typeof App !== 'undefined') App.navigate(App.currentView);
    }
  };
  card.appendChild(btnClean);

  var btnDiag = document.createElement('button');
  btnDiag.className = 'btn btn-ghost';
  btnDiag.style.cssText = 'margin-top:4px;width:100%;font-size:12px;color:var(--text3)';
  btnDiag.textContent = '🔍 Ver y gestionar base de datos local';
  btnDiag.onclick = function() { addDiagPanel(card); };
  card.appendChild(btnDiag);
}

// Añadir botón sync cuando aparece el perfil
var _origObs = _dObs;
var _syncObs = new MutationObserver(function() {
  var t = document.getElementById('topbar-title');
  if (t && t.textContent.includes('Perfil')) {
    setTimeout(addSyncButton, 600);
  }
});
document.addEventListener('DOMContentLoaded', function() {
  _syncObs.observe(document.body, { childList: true, subtree: true });
});
