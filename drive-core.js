/* ═══════════════════════════════════════════════════════
   DRIVE-CORE.JS v2 — Sincronización bidireccional robusta
   PC → Drive → Android
   ═══════════════════════════════════════════════════════ */

const DriveCore = {

  token:        null,
  email:        null,
  clientId:     null,
  clientSecret: null,
  rootId:       null,
  _syncing:     false,
  _syncingTs:   0,
  _timer:       null,
  _folderCache: {},

  ROOT:        'Antalavera ObraApp',
  CONFIG_FILE: 'APP_CONFIG.json',
  VERSION:     '2.0',

  get isConnected() {
    return !!(this.token && this.clientId && this.clientSecret);
  },

  loadConfig() {
    this.clientId     = localStorage.getItem('drive_client_id')     || '';
    this.clientSecret = localStorage.getItem('drive_client_secret') || '';
    this.token        = localStorage.getItem('drive_token')         || '';
    this.email        = localStorage.getItem('drive_user_email')    || '';
    return this.isConnected;
  },

  saveConfig() {
    localStorage.setItem('drive_client_id',     this.clientId     || '');
    localStorage.setItem('drive_client_secret', this.clientSecret || '');
    localStorage.setItem('drive_token',         this.token        || '');
    localStorage.setItem('drive_user_email',    this.email        || '');
  },

  setStatus(state, msg) {
    const el = document.getElementById('drive-sidebar-status');
    const icons = { connected:'☁️', syncing:'🔄', disconnected:'☁️', error:'⚠️' };
    if (el) {
      el.textContent = (icons[state] || '☁️') + ' ' + (msg || state);
      el.style.color = state === 'connected' ? 'rgba(41,182,200,.8)'
                     : state === 'syncing'   ? 'var(--yellow-corp)'
                     : state === 'error'     ? 'var(--red)'
                     : 'var(--text3)';
    }
  },

  /* ── Token refresh automático ── */
  async refreshToken() {
    const rt = localStorage.getItem('drive_refresh_token');
    if (!rt || !this.clientId || !this.clientSecret) return false;
    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: this.clientId, client_secret: this.clientSecret,
          refresh_token: rt, grant_type: 'refresh_token',
        })
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data.access_token) return false;
      this.token = data.access_token;
      localStorage.setItem('drive_token', data.access_token);
      localStorage.setItem('drive_token_ts', String(Date.now() + (data.expires_in||3600)*1000));
      this.setStatus('connected', this.email || 'conectado');
      console.log('[DriveCore] Token refrescado');
      return true;
    } catch(e) { return false; }
  },

  /* ── API Drive con auto-refresh ── */
  async api(method, url, body) {
    const tokenTs = parseInt(localStorage.getItem('drive_token_ts') || '0');
    if (tokenTs && Date.now() > tokenTs - 300000) await this.refreshToken();

    const makeOpts = () => {
      const opts = { method, headers: { 'Authorization': 'Bearer ' + this.token } };
      if (body && typeof body === 'object' && !(body instanceof FormData)) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
      } else if (body) { opts.body = body; }
      return opts;
    };

    let res = await fetch(url, makeOpts());
    if (res.status === 401) {
      const ok = await this.refreshToken();
      if (ok) res = await fetch(url, makeOpts());
      if (!ok || res.status === 401) {
        this.token = null;
        localStorage.removeItem('drive_token');
        this.setStatus('disconnected', 'Sesión expirada — reconecta Drive');
        typeof Toast !== 'undefined' && Toast.show('Sesión Drive expirada. Reconecta en Perfil.', 'error');
        throw new Error('TOKEN_EXPIRED');
      }
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error?.message || 'Error ' + res.status);
    }
    const ct = res.headers.get('content-type') || '';
    return ct.includes('json') ? res.json() : res.text();
  },

  /* ── Carpetas y archivos ── */
  async folder(name, parentId) {
    const key = (parentId||'root') + '/' + name;
    if (this._folderCache[key]) return this._folderCache[key];
    const q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
            + (parentId ? ` and '${parentId}' in parents` : '');
    const res = await this.api('GET', `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=10`);
    if (res.files?.length) { this._folderCache[key] = res.files[0].id; return res.files[0].id; }
    const created = await this.api('POST', 'https://www.googleapis.com/drive/v3/files', {
      name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : []
    });
    this._folderCache[key] = created.id;
    return created.id;
  },

  async findFile(name, parentId) {
    const q = `name='${name}' and '${parentId}' in parents and trashed=false`;
    const res = await this.api('GET', `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=10`);
    return res.files?.[0]?.id || null;
  },

  async listAll(q, fields) {
    let all = [], pageToken = null;
    do {
      const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(${fields})&pageSize=1000`
                + (pageToken ? `&pageToken=${pageToken}` : '');
      const res = await this.api('GET', url);
      all = all.concat(res.files || []);
      pageToken = res.nextPageToken || null;
    } while (pageToken);
    return all;
  },

  async uploadJson(name, data, parentId, existingId) {
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(
      existingId ? { name } : { name, parents: parentId ? [parentId] : [] }
    )], { type: 'application/json' }));
    form.append('file', blob);
    const url = existingId
      ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
    return this.api(existingId ? 'PATCH' : 'POST', url, form);
  },

  async downloadJson(fileId) {
    const text = await this.api('GET', `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
    try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
  },

  /* ── Hash para detectar cambios ── */
  _getPushReg() { try { return JSON.parse(localStorage.getItem('sync_push_reg')||'{}'); } catch { return {}; } },
  _setPushReg(r) { localStorage.setItem('sync_push_reg', JSON.stringify(r)); },
  _hash(obj) { const s=JSON.stringify(obj); let h=0; for(let i=0;i<s.length;i++){h=((h<<5)-h)+s.charCodeAt(i);h|=0;} return String(h); },
  _needsUpload(id, obj) { const r=this._getPushReg(); return r[id]!==this._hash(obj); },
  _markUploaded(id, obj) { const r=this._getPushReg(); r[id]=this._hash(obj); this._setPushReg(r); },

  /* ── Config del dispositivo en Drive ── */
  getDevice() {
    if (window.electronAPI?.isElectron) return 'PC';
    if (/Android/i.test(navigator.userAgent)) return 'ANDROID';
    return 'WEB';
  },

  async pushConfig() {
    if (!this.isConnected) return;
    const rootId = await this.ensureRoot();
    const fileName = `APP_CONFIG_${this.getDevice()}.json`;
    const config = {
      version: this.VERSION, device: this.getDevice(),
      clientId: this.clientId, clientSecret: this.clientSecret,
      estudio: JSON.parse(localStorage.getItem('estudio_perfil')||'{}'),
      transcripcionServicio: localStorage.getItem('transcripcion_servicio')||'groq',
      transcripcionApiKey:   localStorage.getItem('transcripcion_api_key')||'',
      transcripcionIdioma:   localStorage.getItem('transcripcion_idioma')||'auto',
      updatedAt: new Date().toISOString(),
    };
    const existingId = await this.findFile(fileName, rootId);
    await this.uploadJson(fileName, config, rootId, existingId);
  },

  async pullConfig() {
    if (!this.isConnected) return false;
    try {
      const rootId = await this.ensureRoot();
      const device = this.getDevice();
      const myFile = `APP_CONFIG_${device}.json`;
      const otherFile = device === 'PC' ? 'APP_CONFIG_ANDROID.json' : 'APP_CONFIG_PC.json';
      let fileId = await this.findFile(myFile, rootId) || await this.findFile(otherFile, rootId);
      if (!fileId) return false;
      const config = await this.downloadJson(fileId);
      if (!config) return false;
      // Restaurar credenciales propias del dispositivo
      if (config.device === device) {
        if (config.clientId && !this.clientId)     { this.clientId=config.clientId; localStorage.setItem('drive_client_id',config.clientId); }
        if (config.clientSecret && !this.clientSecret) { this.clientSecret=config.clientSecret; localStorage.setItem('drive_client_secret',config.clientSecret); }
        if (config.transcripcionApiKey) localStorage.setItem('transcripcion_api_key', config.transcripcionApiKey);
        if (config.transcripcionServicio) localStorage.setItem('transcripcion_servicio', config.transcripcionServicio);
      }
      // Restaurar perfil (compartido)
      if (config.estudio && Object.keys(config.estudio).length) {
        const local = JSON.parse(localStorage.getItem('estudio_perfil')||'{}');
        if (!local.nombre) localStorage.setItem('estudio_perfil', JSON.stringify(config.estudio));
      }
      return true;
    } catch(e) { console.warn('[DriveCore] pullConfig:', e.message); return false; }
  },

  /* ════════════════════════════════════
     PUSH — Subir a Drive
  ════════════════════════════════════ */
  async ensureRoot() {
    if (this.rootId) return this.rootId;
    this.rootId = await this.folder(this.ROOT, null);
    return this.rootId;
  },

  async push(onProgress) {
    if (this._syncing && Date.now()-this._syncingTs > 120000) this._syncing = false;
    if (!this.isConnected || this._syncing) {
      onProgress?.('❌ No conectado o sincronización en curso');
      return;
    }
    this._syncing = true; this._syncingTs = Date.now();
    this._folderCache = {};
    let uploaded = 0, skipped = 0;

    try {
      const rootId = await this.ensureRoot();
      await this.pushConfig().catch(()=>{});

      const [projects, events, contacts] = await Promise.all([
        DB.getAll('projects').catch(()=>[]),
        DB.getAll('events').catch(()=>[]),
        DB.getAll('contacts').catch(()=>[]),
      ]);

      onProgress?.(`📁 ${projects.length} proyectos, ${events.length} eventos`);
      const proyFolder = await this.folder('PROYECTOS', rootId);

      for (const p of projects) {
        const pExp   = (p.referencia||p.expediente||'').trim();
        const pTitle = (p.nombre||p.name||'').trim();
        const pName  = (pExp ? pExp+' — '+pTitle : pTitle||p.id).replace(/[\/\\:*?"<>|]/g,'_').slice(0,80);
        const pFolder = await this.folder(pName, proyFolder);

        if (this._needsUpload(p.id, p)) {
          const fId = await this.findFile('PROYECTO.json', pFolder);
          await this.uploadJson('PROYECTO.json', p, pFolder, fId);
          this._markUploaded(p.id, p);
          uploaded++;
          onProgress?.('  ↑ '+pName);
        } else { skipped++; }

        const evFolder = await this.folder('EVENTOS', pFolder);
        const evs = events.filter(e=>e.projectId===p.id);

        for (const ev of evs) {
          const evName = ((ev.date||'')+'_'+(ev.title||ev.id).replace(/[\/\\:*?"<>|]/g,'_')).slice(0,50);
          const evF = await this.folder(evName, evFolder);

          if (this._needsUpload(ev.id, ev)) {
            const eid = await this.findFile('EVENTO.json', evF);
            await this.uploadJson('EVENTO.json', ev, evF, eid);
            this._markUploaded(ev.id, ev);
            uploaded++;
          } else { skipped++; }

          // Notas
          const notes = await DB.getAll('notes','eventId',ev.id).catch(()=>[]);
          if (notes.length && this._needsUpload('notes_'+ev.id, notes)) {
            const nid = await this.findFile('NOTAS.json', evF);
            await this.uploadJson('NOTAS.json', notes, evF, nid);
            this._markUploaded('notes_'+ev.id, notes);
            uploaded++;
          }

          // Fotos
          const media = await DB.getAll('media','eventId',ev.id).catch(()=>[]);
          if (media.length && this._needsUpload('media_'+ev.id, media.map(m=>m.id))) {
            const mid = await this.findFile('FOTOS.json', evF);
            await this.uploadJson('FOTOS.json', media, evF, mid);
            this._markUploaded('media_'+ev.id, media.map(m=>m.id));
            uploaded++;
          }

          // Audios
          const audios = await DB.getAll('audios','eventId',ev.id).catch(()=>[]);
          if (audios.length && this._needsUpload('audios_'+ev.id, audios.map(a=>a.id+(a.transcript||'')))) {
            const aid = await this.findFile('AUDIOS.json', evF);
            await this.uploadJson('AUDIOS.json', audios, evF, aid);
            this._markUploaded('audios_'+ev.id, audios.map(a=>a.id+(a.transcript||'')));
            uploaded++;
          }

          // Archivos
          const files = await DB.getAll('files','eventId',ev.id).catch(()=>[]);
          if (files.length && this._needsUpload('files_'+ev.id, files.map(f=>f.id))) {
            const fid2 = await this.findFile('ARCHIVOS.json', evF);
            await this.uploadJson('ARCHIVOS.json', files, evF, fid2);
            this._markUploaded('files_'+ev.id, files.map(f=>f.id));
            uploaded++;
          }
        }
      }

      // Contactos
      if (contacts.length && this._needsUpload('contacts_all', contacts.map(c=>c.id))) {
        const cid = await this.findFile('CONTACTOS.json', rootId);
        await this.uploadJson('CONTACTOS.json', contacts, rootId, cid);
        this._markUploaded('contacts_all', contacts.map(c=>c.id));
        uploaded++;
      }

      localStorage.setItem('sync_last_push', new Date().toISOString());
      onProgress?.(`✅ Subida: ${uploaded} actualizados, ${skipped} sin cambios`);

    } catch(e) {
      console.error('[DriveCore push]', e);
      onProgress?.('❌ Error: '+e.message);
      throw e;
    } finally {
      this._syncing = false;
    }
  },

  /* ════════════════════════════════════
     PULL — Descargar de Drive
  ════════════════════════════════════ */
  async pull(onProgress) {
    if (this._syncing && Date.now()-this._syncingTs > 120000) this._syncing = false;
    if (!this.isConnected || this._syncing) {
      onProgress?.('❌ No conectado o sincronización en curso');
      return;
    }
    this._syncing = true; this._syncingTs = Date.now();
    this._folderCache = {};

    try {
      const rootId = await this.ensureRoot();
      await this.pullConfig();

      const deletions = JSON.parse(localStorage.getItem('sync_deleted')||'[]');

      // Buscar carpeta PROYECTOS
      const rootFiles = await this.listAll(`'${rootId}' in parents and trashed=false`, 'id,name,mimeType');
      const proyFolderObj = rootFiles.find(f=>f.name==='PROYECTOS');
      if (!proyFolderObj) { onProgress?.('Sin proyectos en Drive'); return; }

      const proyFolders = await this.listAll(
        `'${proyFolderObj.id}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
        'id,name'
      );
      onProgress?.(`↓ ${proyFolders.length} proyectos en Drive`);

      for (const pF of proyFolders) {
        const fichaId = await this.findFile('PROYECTO.json', pF.id);
        if (!fichaId) continue;
        const pData = await this.downloadJson(fichaId);
        if (!pData?.id) continue;
        if (deletions.some(d=>d.id===pData.id)) continue;

        const local = await DB.get('projects', pData.id).catch(()=>null);
        if (!local || this._hash(pData) !== this._hash(local)) {
          await DB.put('projects', pData).catch(()=>{});
        }

        // Eventos
        const evFolderId = await this.findFile('EVENTOS', pF.id);
        if (!evFolderId) continue;

        const evFolders = await this.listAll(
          `'${evFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
          'id,name'
        );

        for (const evF of evFolders) {
          const evFileId = await this.findFile('EVENTO.json', evF.id);
          if (!evFileId) continue;
          const evData = await this.downloadJson(evFileId);
          if (!evData?.id) continue;
          if (deletions.some(d=>d.id===evData.id)) continue;

          const localEv = await DB.get('events', evData.id).catch(()=>null);
          if (!localEv || this._hash(evData)!==this._hash(localEv)) {
            await DB.put('events', evData).catch(()=>{});
          }

          // Notas
          const notasId = await this.findFile('NOTAS.json', evF.id);
          if (notasId) {
            const notas = await this.downloadJson(notasId);
            if (Array.isArray(notas)) for (const n of notas) {
              const ln = await DB.get('notes',n.id).catch(()=>null);
              if (!ln) await DB.put('notes',n).catch(()=>{});
            }
          }

          // Fotos
          const fotosId = await this.findFile('FOTOS.json', evF.id);
          if (fotosId) {
            const fotos = await this.downloadJson(fotosId);
            if (Array.isArray(fotos)) for (const m of fotos) {
              if (!m?.id) continue;
              const lm = await DB.get('media',m.id).catch(()=>null);
              if (!lm) await DB.put('media',m).catch(()=>{});
            }
          }

          // Audios
          const audiosId = await this.findFile('AUDIOS.json', evF.id);
          if (audiosId) {
            const audios = await this.downloadJson(audiosId);
            if (Array.isArray(audios)) for (const a of audios) {
              if (!a?.id) continue;
              const la = await DB.get('audios',a.id).catch(()=>null);
              if (!la || (a.transcript && !la.transcript)) await DB.put('audios',a).catch(()=>{});
            }
          }

          // Archivos
          const archivosId = await this.findFile('ARCHIVOS.json', evF.id);
          if (archivosId) {
            const archivos = await this.downloadJson(archivosId);
            if (Array.isArray(archivos)) for (const f of archivos) {
              if (!f?.id) continue;
              const lf = await DB.get('files',f.id).catch(()=>null);
              if (!lf) await DB.put('files',f).catch(()=>{});
            }
          }
        }
        onProgress?.('  ↓ '+(pData.nombre||pData.name||''));
      }

      // Contactos
      const contId = await this.findFile('CONTACTOS.json', rootId);
      if (contId) {
        const conts = await this.downloadJson(contId);
        if (Array.isArray(conts)) for (const c of conts) {
          const lc = await DB.get('contacts',c.id).catch(()=>null);
          if (!lc) await DB.put('contacts',c).catch(()=>{});
        }
      }

      localStorage.setItem('sync_last_pull', new Date().toISOString());
      onProgress?.('✅ Descarga completada');

    } catch(e) {
      console.error('[DriveCore pull]', e);
      onProgress?.('❌ Error: '+e.message);
      throw e;
    } finally {
      this._syncing = false;
    }
  },

  queuePush() {
    clearTimeout(this._timer);
    this._timer = setTimeout(()=>{
      if (this.isConnected && !this._syncing) {
        this.push(()=>{}).catch(e=>console.warn('[DriveCore queuePush]',e.message));
      }
    }, 5000);
  },

  recordDeletion(type, id) {
    const reg = JSON.parse(localStorage.getItem('sync_deleted')||'[]');
    reg.push({type,id,ts:Date.now()});
    if (reg.length>500) reg.splice(0,reg.length-500);
    localStorage.setItem('sync_deleted', JSON.stringify(reg));
  },

  getDeletions() { return JSON.parse(localStorage.getItem('sync_deleted')||'[]'); },

  async init() {
    this.loadConfig();
    const freshToken = localStorage.getItem('drive_token');
    if (freshToken && !this.token) { this.token=freshToken; this.email=localStorage.getItem('drive_user_email')||''; }
    if (!this.isConnected) { this.setStatus('disconnected','Drive: no conectado'); return; }
    this.setStatus('connected', this.email||'conectado');

    if (!DB._driveCoreHooked) {
      const origPut = DB.put.bind(DB);
      DB.put = async(store,data)=>{ const r=await origPut(store,data); DriveCore.queuePush(); return r; };
      DB._driveCoreHooked = true;
    }

    // Pull automático solo en Android/web
    if (!window.electronAPI?.isElectron) {
      setTimeout(async()=>{
        try {
          this.setStatus('syncing','Sincronizando...');
          await this.pull(()=>{});
          this.setStatus('connected',this.email||'conectado');
          if (typeof App!=='undefined') App.navigate(App.currentView||'dashboard');
        } catch(e) {
          this.setStatus('connected',this.email||'conectado');
        }
      }, 2000);
    }
  },
};

/* ── Arranque ── */
window.addEventListener('DOMContentLoaded', ()=>{
  setTimeout(()=>DriveCore.init(), 800);

  // Vigilar token aparecido después de OAuth
  let _wc=0;
  const _wt = setInterval(()=>{
    _wc++;
    if (_wc>30){clearInterval(_wt);return;}
    const t=localStorage.getItem('drive_token');
    if (t && !DriveCore.token) {
      DriveCore.loadConfig();
      DriveCore.setStatus('connected',DriveCore.email||'conectado');
      if (!DB._driveCoreHooked) {
        const op=DB.put.bind(DB);
        DB.put=async(s,d)=>{const r=await op(s,d);DriveCore.queuePush();return r;};
        DB._driveCoreHooked=true;
      }
      clearInterval(_wt);
    }
  }, 1000);
});

window.__onDriveConnected = function(token, email) {
  DriveCore.token        = token;
  DriveCore.email        = email;
  DriveCore.clientId     = localStorage.getItem('drive_client_id')     || DriveCore.clientId;
  DriveCore.clientSecret = localStorage.getItem('drive_client_secret') || DriveCore.clientSecret;
  localStorage.setItem('drive_token_ts', String(Date.now()+3600000));
  DriveCore.saveConfig();
  DriveCore.setStatus('connected', email);
  if (!DB._driveCoreHooked) {
    const op=DB.put.bind(DB);
    DB.put=async(s,d)=>{const r=await op(s,d);DriveCore.queuePush();return r;};
    DB._driveCoreHooked=true;
  }
  setTimeout(()=>DriveCore.push(()=>{}).catch(()=>{}), 2000);
};

window.Sync = {
  get isConnected() { return DriveCore.isConnected; },
  push:           (cb)=>DriveCore.push(cb),
  pull:           (cb)=>DriveCore.pull(cb),
  queuePush:      ()=>DriveCore.queuePush(),
  recordDeletion: (t,i)=>DriveCore.recordDeletion(t,i),
  getDeletions:   ()=>DriveCore.getDeletions(),
};
