/* ═══════════════════════════════════════════════════════════════════
   DRIVE-CORE v3 — Autenticación + sincronización con Google Drive
   Módulo único. Sustituye a sync.js, drive-sync.js, al objeto Drive
   de drive-estudio.js y al parche de conexión de drive-fix.js.

   MODELO DE DATOS EN DRIVE  (carpeta «Antalavera ObraApp»)
     SYNC_V3/projects.json      { v, records:{ id: registro | lápida } }
     SYNC_V3/contacts.json
     SYNC_V3/events.json
     SYNC_V3/notes.json
     SYNC_V3/media_index.json   metadatos de fotos, audios y archivos
     SYNC_V3/config.json        perfil del estudio (compartido)
     ARCHIVOS/<proyecto> [id8]/<fecha título> [id8]/foto_….jpg …
                                binarios reales, legibles desde Drive

   REGLAS
   - Una sola operación: sync() = descargar → fusionar → subir.
   - Fusión por registro: gana el updatedAt mayor. Un borrado es una
     «lápida» {id,_deleted:true,updatedAt} que viaja como un registro más.
   - Los datos que llegan de Drive se escriben con DB.putRaw, que NO
     toca updatedAt (DB.put lo reescribía y falseaba toda comparación).
   - Los binarios se suben una vez; solo se resuben si cambia su contenido.
   - El access token se renueva solo con el refresh_token.
   ═══════════════════════════════════════════════════════════════════ */

const DriveCore = {

  ROOT:        'Antalavera ObraApp',
  SYNC_DIR:    'SYNC_V3',
  FILES_DIR:   'ARCHIVOS',
  COLLECTIONS: ['projects', 'contacts', 'events', 'notes'],
  BLOB_STORES: ['media', 'audios', 'files'],
  SCOPES: 'https://www.googleapis.com/auth/drive.file '
        + 'https://www.googleapis.com/auth/gmail.send '
        + 'https://www.googleapis.com/auth/userinfo.email',
  LIST_VIEWS:  ['dashboard', 'projects', 'calendar', 'agents'],

  token: '', tokenExp: 0, refreshToken: '', email: '', clientId: '', clientSecret: '',
  _syncing: false, _again: false, _timer: null, _refreshP: null, _current: null, _progress: [], _subs: [],
  _rawPut: null, _rawDelete: null, _hooked: false, _lastError: '',

  /* ════════════════════════ utilidades ════════════════════════ */

  _ls(k, d)  { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  _lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn('[DriveCore] localStorage', k, e.message); } },
  _ts(r)     { const t = r && r.updatedAt ? Date.parse(r.updatedAt) : 0; return isNaN(t) ? 0 : t; },
  _id8(id)   { const t = String(id == null ? '' : id); return /^\d+$/.test(t) ? t.slice(-8) : t.replace(/-/g, '').slice(0, 8); },   // ids numéricos antiguos: los últimos dígitos son los que distinguen
  _safe(s)   { return String(s || '').replace(/[\/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80); },
  _q(s)      { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); },
  _sleep(ms) { return new Promise(r => setTimeout(r, ms)); },

  _hash(str) {                       // FNV-1a 32 bits
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16);
  },
  /* Huella del contenido binario: solo la carga base64 (la cabecera data:… puede variar entre dispositivos) */
  _rev(dataUrl) {
    if (!dataUrl) return '';
    const p = dataUrl.slice(dataUrl.indexOf(',') + 1);
    return p.length + '-' + this._hash(p);
  },

  async _dataUrlToBlob(dataUrl, type) {
    const b = await (await fetch(dataUrl)).blob();
    return type && b.type !== type ? new Blob([b], { type }) : b;
  },
  async _blobToDataUrl(blob, type) {
    const b = type ? new Blob([blob], { type }) : blob;
    if (typeof FileReader !== 'undefined') {
      return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); });
    }
    return 'data:' + (b.type || 'application/octet-stream') + ';base64,' + Buffer.from(await b.arrayBuffer()).toString('base64');
  },
  _ext(rec, store) {
    const m = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm',
                'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'application/pdf': 'pdf' };
    const real = ((rec.dataUrl || '').match(/^data:([^;,]+)/) || [])[1] || rec.type || '';
    return m[real.split(';')[0]] || (store === 'media' ? 'jpg' : store === 'audios' ? 'webm' : 'bin');
  },
  _mime(rec) { return ((rec.dataUrl || '').match(/^data:([^;,]+)/) || [])[1] || rec.type || 'application/octet-stream'; },

  getDevice() {
    if (typeof window !== 'undefined' && window.electronAPI?.isElectron) return 'pc';
    if (typeof navigator !== 'undefined' && /Android|iPhone|iPad/i.test(navigator.userAgent || '')) return 'movil';
    return 'web';
  },

  /* ════════════════════════ estado local ════════════════════════ */

  loadConfig() {
    this.clientId     = localStorage.getItem('drive_client_id')     || '';
    this.clientSecret = localStorage.getItem('drive_client_secret') || '';
    this.token        = localStorage.getItem('drive_token')         || '';
    this.tokenExp     = parseInt(localStorage.getItem('drive_token_ts') || '0', 10) || 0;
    this.refreshToken = localStorage.getItem('drive_refresh_token') || '';
    this.email        = localStorage.getItem('drive_user_email')    || '';
    return this.isConnected;
  },

  /* Conectado = hay credenciales y, o bien refresh_token, o bien un access token aún vigente */
  get isConnected() {
    return !!(this.clientId && this.clientSecret &&
              (this.refreshToken || (this.token && this.tokenExp > Date.now())));
  },

  _state()      { return this._ls('sync3_state', { files: {}, sig: {}, blobScan: false, lastSync: '' }); },
  _saveState(s) { this._lsSet('sync3_state', s); },
  _tombs()      { return this._ls('sync3_tomb', {}); },
  _dirty()      { return this._ls('sync3_dirty', {}); },

  _addTomb(store, id) {
    const t = this._tombs(); t[store + '|' + id] = new Date().toISOString(); this._lsSet('sync3_tomb', t);
    const d = this._dirty(); if (d[store + '|' + id]) { delete d[store + '|' + id]; this._lsSet('sync3_dirty', d); }
  },
  _markDirty(store, id) {
    const d = this._dirty(); d[store + '|' + id] = 1; this._lsSet('sync3_dirty', d);
    const t = this._tombs(); if (t[store + '|' + id]) { delete t[store + '|' + id]; this._lsSet('sync3_tomb', t); }
  },

  setStatus(state, msg) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('drive-sidebar-status');
    if (!el) return;
    const icons = { connected: '☁️', syncing: '🔄', disconnected: '☁️', error: '⚠️', offline: '📴' };
    el.textContent = (icons[state] || '☁️') + ' ' + (msg || state);
    el.style.color = state === 'connected' ? 'rgba(41,182,200,.8)'
                   : state === 'syncing'   ? 'var(--yellow-corp)'
                   : state === 'error'     ? 'var(--red)'
                   : 'var(--text3)';
    el.title = state === 'error' ? (this._lastError || '') : '';
  },
  _statusIdle() {
    const last = this._state().lastSync;
    const hhmm = last ? new Date(last).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : '';
    this.setStatus('connected', (this.email || 'conectado') + (hhmm ? ' · ' + hhmm : ''));
  },

  /* ════════════════════════ OAuth ════════════════════════ */

  _redirectUri() {
    if (this.getDevice() === 'pc') return 'http://127.0.0.1:3737';
    return location.origin + location.pathname.replace(/[^/]*$/, '');   // carpeta de la app, con / final
  },

  async connect(id, secret) {
    id     = (id     || localStorage.getItem('drive_client_id')     || '').trim();
    secret = (secret || localStorage.getItem('drive_client_secret') || '').trim();
    if (!id)     throw new Error('Introduce el Client ID');
    if (!secret) throw new Error('Introduce el Client Secret');
    localStorage.setItem('drive_client_id', id);
    localStorage.setItem('drive_client_secret', secret);
    this.clientId = id; this.clientSecret = secret;

    const b64u = buf => btoa(String.fromCharCode.apply(null, new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    const rnd = new Uint8Array(32); crypto.getRandomValues(rnd);
    const verifier  = b64u(rnd);
    const challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const redirect  = this._redirectUri();
    localStorage.setItem('oauth_verifier', verifier);
    localStorage.setItem('oauth_redirect_uri', redirect);      // el canje usará EXACTAMENTE la misma URI

    const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth'
      + '?client_id=' + encodeURIComponent(id)
      + '&redirect_uri=' + encodeURIComponent(redirect)
      + '&response_type=code'
      + '&scope=' + encodeURIComponent(this.SCOPES)
      + '&code_challenge=' + challenge + '&code_challenge_method=S256'
      + '&access_type=offline&prompt=consent';

    if (this.getDevice() === 'pc' && typeof window.electronAPI.oauthStart === 'function') {
      const r = await window.electronAPI.oauthStart({ authUrl });
      if (r && r.ok === false) throw new Error('No se pudo abrir el servidor OAuth local: ' + r.error);
    } else {
      location.href = authUrl;                                  // vuelve a index.html?code=…
    }
  },

  async handleCode(code) {
    const body = new URLSearchParams({
      client_id: this.clientId || localStorage.getItem('drive_client_id') || '',
      client_secret: this.clientSecret || localStorage.getItem('drive_client_secret') || '',
      code,
      code_verifier: localStorage.getItem('oauth_verifier') || '',
      redirect_uri: localStorage.getItem('oauth_redirect_uri') || this._redirectUri(),
      grant_type: 'authorization_code',
    });
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const data = await r.json();
    if (data.error) throw new Error(data.error + (data.error_description ? ' — ' + data.error_description : ''));
    this._storeToken(data);
    localStorage.removeItem('oauth_verifier');
    try {
      const info = await this.api('GET', 'https://www.googleapis.com/oauth2/v2/userinfo');
      this.email = info.email || '';
      localStorage.setItem('drive_user_email', this.email);
    } catch (e) { console.warn('[DriveCore] userinfo', e.message); }
    this.loadConfig();
    this._statusIdle();
    return this.email;
  },

  _storeToken(data) {
    this.token    = data.access_token;
    this.tokenExp = Date.now() + ((data.expires_in || 3600) * 1000);
    localStorage.setItem('drive_token', this.token);
    localStorage.setItem('drive_token_ts', String(this.tokenExp));
    if (data.refresh_token) { this.refreshToken = data.refresh_token; localStorage.setItem('drive_refresh_token', data.refresh_token); }
  },

  async _refresh() {
    if (this._refreshP) return this._refreshP;
    this._refreshP = (async () => {
      const body = new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, refresh_token: this.refreshToken, grant_type: 'refresh_token' });
      const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      const data = await r.json().catch(() => ({}));
      if (data.error || !data.access_token) {
        if (data.error === 'invalid_grant') {                   // revocado o caducado: hay que reconectar
          this.refreshToken = ''; this.token = ''; this.tokenExp = 0;
          ['drive_refresh_token', 'drive_token', 'drive_token_ts'].forEach(k => localStorage.removeItem(k));
        }
        throw new Error('AUTH: ' + (data.error || 'HTTP ' + r.status) + ' — reconecta Google Drive en Perfil del estudio');
      }
      this._storeToken(data);
      return this.token;
    })();
    try { return await this._refreshP; } finally { this._refreshP = null; }
  },

  async getToken() {
    if (this.token && this.tokenExp > Date.now() + 60000) return this.token;
    if (this.refreshToken) return this._refresh();
    throw new Error('AUTH: sesión caducada — reconecta Google Drive en Perfil del estudio');
  },

  disconnect() {
    clearTimeout(this._timer);
    this.token = ''; this.tokenExp = 0; this.refreshToken = ''; this.email = '';
    ['drive_token', 'drive_token_ts', 'drive_refresh_token', 'drive_user_email', 'drive_user_name'].forEach(k => localStorage.removeItem(k));
    this.setStatus('disconnected', 'Drive: no conectado');
  },

  /* ════════════════════════ API de Drive ════════════════════════ */

  /* opts.raw → devuelve Response; opts.headers → cabeceras extra. Reintenta 401 (una vez, renovando) y 403-cuota/429/5xx */
  async api(method, url, body, opts = {}) {
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      const headers = Object.assign({ Authorization: 'Bearer ' + await this.getToken() }, opts.headers || {});
      const init = { method, headers };
      const isBin = typeof Blob !== 'undefined' && body instanceof Blob;
      const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
      if (body && typeof body === 'object' && !isBin && !isForm) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      else if (body) init.body = body;

      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const tmo = ctl ? setTimeout(() => ctl.abort(), opts.timeout || (isBin ? 300000 : 60000)) : null;   // una red colgada no bloquea la sincronización para siempre
      if (ctl) init.signal = ctl.signal;
      let res;
      try { res = await fetch(url, init); }
      catch (e) {
        if (tmo) clearTimeout(tmo);
        if (attempt < 3) { await this._sleep(1500 * (attempt + 1)); continue; }
        throw new Error(e.name === 'AbortError' ? 'Tiempo de espera agotado: la conexión es demasiado lenta o se ha cortado' : 'Sin conexión con Google (' + e.message + ')');
      }
      if (tmo) clearTimeout(tmo);
      if (res.status === 401 && !authRetried) { authRetried = true; this.token = ''; this.tokenExp = 0; attempt--; continue; }
      if (res.ok) {
        if (opts.raw) return res;
        if (res.status === 204) return null;
        return (res.headers.get('content-type') || '').includes('json') ? res.json() : res.text();
      }
      const err = await res.json().catch(() => ({}));
      const reason = err?.error?.errors?.[0]?.reason || '';
      const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimit/i.test(reason));
      if (retryable && attempt < 4) { await this._sleep(Math.min(16000, 800 * Math.pow(2, attempt)) + Math.random() * 400); continue; }
      const e = new Error(err?.error?.message || ('Error HTTP ' + res.status));
      e.status = res.status;
      throw e;
    }
  },

  async _listAll(q, fields) {
    let out = [], pageToken = '';
    do {
      const res = await this.api('GET', 'https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q)
        + '&fields=' + encodeURIComponent('nextPageToken,files(' + fields + ')') + '&pageSize=1000' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
      out = out.concat(res.files || []);
      pageToken = res.nextPageToken || '';
    } while (pageToken);
    return out;
  },

  /* Carpeta por nombre bajo un padre, con caché persistente (clave lógica → id) */
  async _folder(key, name, parentId) {
    const ids = this._ls('sync3_ids', {});
    if (ids[key]) return ids[key];
    const q = "name='" + this._q(name) + "' and mimeType='application/vnd.google-apps.folder' and trashed=false and '" + (parentId || 'root') + "' in parents";
    const found = await this._listAll(q, 'id,name');
    const id = found.length ? found[0].id
      : (await this.api('POST', 'https://www.googleapis.com/drive/v3/files?fields=id', { name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : undefined })).id;
    const ids2 = this._ls('sync3_ids', {}); ids2[key] = id; this._lsSet('sync3_ids', ids2);
    return id;
  },
  _forgetIds(prefixes) {
    const ids = this._ls('sync3_ids', {});
    Object.keys(ids).forEach(k => { if (!prefixes || prefixes.some(p => k.startsWith(p))) delete ids[k]; });
    this._lsSet('sync3_ids', ids);
  },

  /* Sube un archivo (crea o reemplaza contenido). ≤5 MB multipart; mayor, subida reanudable */
  async _upload(name, blob, parentId, existingId) {
    const meta = existingId ? { name } : { name, parents: [parentId] };
    const base = 'https://www.googleapis.com/upload/drive/v3/files' + (existingId ? '/' + existingId : '');
    const fields = '&fields=id,md5Checksum';
    if (blob.size <= 5 * 1024 * 1024) {
      const boundary = 'obraapp' + Date.now().toString(36) + Math.random().toString(36).slice(2);
      const body = new Blob([
        '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n',
        '--' + boundary + '\r\nContent-Type: ' + (blob.type || 'application/octet-stream') + '\r\n\r\n', blob, '\r\n--' + boundary + '--',
      ], { type: 'multipart/related; boundary=' + boundary });
      return this.api(existingId ? 'PATCH' : 'POST', base + '?uploadType=multipart' + fields, body, { headers: { 'Content-Type': 'multipart/related; boundary=' + boundary } });
    }
    const start = await this.api(existingId ? 'PATCH' : 'POST', base + '?uploadType=resumable' + fields, meta,
      { raw: true, headers: { 'X-Upload-Content-Type': blob.type || 'application/octet-stream', 'X-Upload-Content-Length': String(blob.size) } });
    const session = start.headers.get('Location');
    if (!session) throw new Error('Drive no devolvió la sesión de subida');
    return this.api('PUT', session, blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream' } });
  },

  async _downloadJson(fileId) {
    const t = await this.api('GET', 'https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media');
    if (typeof t !== 'string') return t;
    try { return JSON.parse(t); } catch { throw new Error('JSON corrupto en Drive (' + fileId + ')'); }
  },

  /* Sube un JSON de SYNC_V3 comprobando que nadie lo cambió desde que lo leímos */
  async _putSyncFile(name, obj, dirId, known) {
    if (known?.id) {
      const cur = await this.api('GET', 'https://www.googleapis.com/drive/v3/files/' + known.id + '?fields=md5Checksum,trashed');
      if (cur.trashed || cur.md5Checksum !== known.md5) { const e = new Error('CONFLICT'); e.conflict = true; throw e; }
    }
    const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
    const r = await this._upload(name, blob, dirId, known?.id);
    return { id: r.id, md5: r.md5Checksum };
  },

  /* ════════════════════════ sincronización ════════════════════════ */

  /* Punto de entrada único. Si ya hay una sincronización en marcha (p. ej. la automática al abrir),
     quien llama se ENGANCHA a ella: recibe lo ya registrado, el progreso en vivo y su resultado. */
  sync(onProgress) {
    if (this._syncing && this._current) {
      if (onProgress) { this._progress.forEach(m => { try { onProgress(m); } catch {} }); this._subs.push(onProgress); }
      else this._again = true;
      return this._current;
    }
    this._progress = []; this._subs = onProgress ? [onProgress] : [];
    this._current = this._sync();
    return this._current;
  },

  async _sync() {
    const log = m => {
      this._progress.push(m); if (this._progress.length > 400) this._progress.shift();
      this._subs.forEach(fn => { try { fn(m); } catch {} });
    };
    if (!this.isConnected) { log('No conectado a Drive'); return { skipped: 'no-conectado' }; }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { this.setStatus('offline', 'Sin conexión — pendiente'); log('Sin conexión'); return { skipped: 'offline' }; }
    if (this._syncing) { this._again = true; log('Ya hay una sincronización en curso; se repetirá al terminar'); return { skipped: 'en-curso' }; }

    this._syncing = true; this._again = false;
    const sum = { down: 0, up: 0, blobUp: 0, blobDown: 0, blobErr: 0, removed: 0 };
    try {
      this.setStatus('syncing', 'Sincronizando…');
      const rootId = this._rootId = await this._folder('root', this.ROOT, null);
      const dirId  = await this._folder('sync', this.SYNC_DIR, rootId);
      log('Cuenta: ' + (this.email || '?') + ' · dispositivo: ' + this.getDevice() + ' · versión ' + (self.APP_VERSION || '') + ' ' + (self.APP_BUILD || ''));
      log('Carpeta en Drive: https://drive.google.com/drive/folders/' + rootId);
      const remote = await this._remoteFiles(dirId);
      const phase = t => { log('· ' + t); this.setStatus('syncing', t + '…'); };
      phase('Respaldo inicial');
      await this._initialSnapshot(log);

      for (const coll of this.COLLECTIONS) { phase('Tabla ' + coll); await this._retryConflict(() => this._syncCollection(coll, dirId, remote, sum, log), dirId, remote); }
      phase('Perfil del estudio');
      await this._retryConflict(() => this._syncConfig(dirId, remote, log), dirId, remote);
      phase('Fotos, audios y archivos');
      await this._syncBlobs(rootId, dirId, remote, sum, log);

      const st = this._state(); st.lastSync = new Date().toISOString(); this._saveState(st);
      this._lastError = '';
      this._statusIdle();
      log('✅ Sincronizado — ↓' + sum.down + ' registros recibidos · ' + sum.up + ' tablas enviadas · archivos ↓' + sum.blobDown + ' ↑' + sum.blobUp
          + (sum.removed ? ' · ' + sum.removed + ' borrados' : '') + (sum.blobErr ? ' · ⚠️ ' + sum.blobErr + ' archivos pendientes' : ''));
      this._afterSync(sum);
      return sum;
    } catch (e) {
      this._lastError = e.message;
      if (e.status === 404) this._forgetIds();                  // carpeta/archivo borrado a mano en Drive: se relocaliza en el siguiente intento
      this.setStatus('error', /^AUTH/.test(e.message) ? 'Reconectar Drive' : 'Error de sincronización');
      log('❌ ' + e.message);
      throw e;
    } finally {
      this._syncing = false;
      if (this._again) { this._again = false; this.queue(3000); }
    }
  },

  async _remoteFiles(dirId) {
    const list = await this._listAll("'" + dirId + "' in parents and trashed=false", 'id,name,md5Checksum,modifiedTime');
    const map = {};
    for (const f of list) {                                     // si hubiera duplicados, el más reciente
      if (!map[f.name] || (f.modifiedTime || '') > (map[f.name].modifiedTime || '')) map[f.name] = { id: f.id, md5: f.md5Checksum, modifiedTime: f.modifiedTime };
    }
    return map;
  },

  async _retryConflict(fn, dirId, remote) {
    for (let i = 0; ; i++) {
      try { return await fn(); }
      catch (e) {
        if (!e.conflict || i >= 3) throw e;
        Object.assign(remote, await this._remoteFiles(dirId));  // otro dispositivo escribió: releer y refundir
      }
    }
  },

  /* Contenido de un registro sin su sello de tiempo, con claves ordenadas (para saber si dos versiones dicen lo mismo) */
  _core(r) { const o = {}; Object.keys(r).filter(k => k !== 'updatedAt').sort().forEach(k => { o[k] = r[k]; }); return JSON.stringify(o); },

  /* Toda versión que pierde una fusión se conserva en Drive: CONFLICTOS/<tabla>_<dispositivo>_<fecha>.json */
  async _saveLosers(coll, losers, log) {
    if (!losers.length) return;
    try {
      const dir = await this._folder('conf', 'CONFLICTOS', this._rootId);
      const name = coll + '_' + this.getDevice() + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
      await this._upload(name, new Blob([JSON.stringify({ collection: coll, device: this.getDevice(), losers }, null, 1)], { type: 'application/json' }), dir);
      log('  ' + coll + ': ' + losers.length + ' versiones sobrescritas guardadas en CONFLICTOS/' + name);
    } catch (e) { throw new Error('No se pudo guardar en Drive la copia de las versiones que se iban a sobrescribir (' + e.message + '). No se ha modificado nada en este dispositivo.'); }
  },

  /* Antes de la PRIMERA fusión de un dispositivo: copia íntegra de sus tablas de texto en Drive (CONFLICTOS/respaldo_inicial_…) */
  async _initialSnapshot(log) {
    if (localStorage.getItem('sync3_snapshot')) return;
    const data = {};
    for (const c of this.COLLECTIONS) data[c] = await DB.getAll(c);
    const n = this.COLLECTIONS.reduce((a, c) => a + data[c].length, 0);
    if (n) {
      const dir = await this._folder('conf', 'CONFLICTOS', this._rootId);
      const name = 'respaldo_inicial_' + this.getDevice() + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
      await this._upload(name, new Blob([JSON.stringify({ device: this.getDevice(), date: new Date().toISOString(), stores: data })], { type: 'application/json' }), dir);
      log('  respaldo inicial de este dispositivo guardado en Drive: CONFLICTOS/' + name + ' (' + n + ' registros)');
    }
    localStorage.setItem('sync3_snapshot', new Date().toISOString());
  },

  _localSig(records, tombKeys, tombs) {
    let max = 0; for (const r of records) { const t = this._ts(r); if (t > max) max = t; }
    let tmax = ''; for (const k of tombKeys) if (tombs[k] > tmax) tmax = tombs[k];
    return records.length + '|' + max + '|' + tombKeys.length + '|' + tmax;
  },

  async _syncCollection(coll, dirId, remote, sum, log) {
    const name  = coll + '.json';
    const st    = this._state();
    const tombs = this._tombs();
    const tKeys = Object.keys(tombs).filter(k => k.startsWith(coll + '|'));
    const local = await DB.getAll(coll);
    const r     = remote[name];
    if (r && st.files[name]?.md5 === r.md5 && st.sig[coll] === this._localSig(local, tKeys, tombs)) return;   // nada cambió en ningún lado

    const rem = r ? ((await this._downloadJson(r.id)).records || {}) : {};
    const loc = {};
    for (const rec of local) loc[rec.id] = rec;
    for (const k of tKeys) {
      const id = k.slice(coll.length + 1), tomb = { id, _deleted: true, updatedAt: tombs[k] };
      if (!loc[id] || this._ts(tomb) >= this._ts(loc[id])) loc[id] = tomb;
    }

    const first = st.sig[coll] === undefined, isPC = this.getDevice() === 'pc';
    const out = {}, losers = [], todo = []; let changedRemote = false, down = 0, removed = 0;
    for (const id of new Set([...Object.keys(loc), ...Object.keys(rem)])) {
      const L = loc[id], R = rem[id];
      const bothLive = L && R && !L._deleted && !R._deleted;
      if (bothLive && this._core(L) === this._core(R)) { out[id] = R; continue; }        // mismo contenido, distinto sello: no es un cambio
      // Primera fusión de este dispositivo: los sellos heredados no son fiables (el sistema anterior los reescribía al
      // descargar). Si el contenido difiere manda el PC: en el PC gana lo local; en móvil/web gana Drive. Lo que pierde se guarda.
      const force = first && bothLive ? (isPC ? 'L' : 'R') : '';
      if (force !== 'R' && L && (!R || force === 'L' || this._ts(L) > this._ts(R))) {
        if (bothLive) losers.push({ from: 'drive', record: R });
        if (force === 'L' && this._ts(L) <= this._ts(R)) {       // gana por regla, no por fecha: se re-sella para que no lo pise otro dispositivo
          const L2 = Object.assign({}, L, { updatedAt: new Date().toISOString() });
          todo.push(() => this._rawPut(coll, L2)); out[id] = L2;
        } else out[id] = L;
        changedRemote = true; continue;
      }
      out[id] = R;
      if (R._deleted) {
        if (L && !L._deleted) { losers.push({ from: this.getDevice(), record: L, reason: 'borrado en otro dispositivo' }); todo.push(() => this._rawDelete(coll, L.id).catch(() => {})); removed++; }
      } else if (!L || L._deleted || force === 'R' || this._ts(R) > this._ts(L)) {
        if (bothLive) losers.push({ from: this.getDevice(), record: L });
        todo.push(() => this._rawPut(coll, R)); down++;
      }
    }
    await this._saveLosers(coll, losers, log);      // primero se pone a salvo lo que se va a sobrescribir…
    for (const fn of todo) await fn();              // …y solo entonces se escribe en este dispositivo

    let known = r;
    if (changedRemote) {
      known = await this._putSyncFile(name, { v: 3, collection: coll, updatedAt: new Date().toISOString(), device: this.getDevice(), records: out }, dirId, r);
      remote[name] = known; sum.up++;
    }
    // Las lápidas ya están en Drive (o perdieron contra un registro más nuevo): se retiran del registro local
    const t2 = this._tombs(); tKeys.forEach(k => delete t2[k]); this._lsSet('sync3_tomb', t2);

    const st2 = this._state(), t3 = this._tombs();
    st2.files[name] = known ? { id: known.id, md5: known.md5 } : undefined;
    st2.sig[coll]   = this._localSig(await DB.getAll(coll), Object.keys(t3).filter(k => k.startsWith(coll + '|')), t3);
    this._saveState(st2);
    sum.down += down; sum.removed += removed;
    if (down || removed || changedRemote) log('  ' + coll + ': ↓' + down + (removed ? ' ✕' + removed : '') + (changedRemote ? ' ↑' : ''));
  },

  /* Perfil del estudio y ajustes compartidos (sin credenciales ni claves de API) */
  async _syncConfig(dirId, remote, log) {
    const name = 'config.json', st = this._state(), r = remote[name];
    const localObj = {
      estudio: this._ls('estudio_perfil', {}),
      transcripcionServicio: localStorage.getItem('transcripcion_servicio') || '',
      transcripcionIdioma:   localStorage.getItem('transcripcion_idioma')   || '',
    };
    const localSig   = this._hash(JSON.stringify(localObj));
    const hasLocal   = !!(localObj.estudio && localObj.estudio.nombre);
    const first      = st.sig.config === undefined;
    const localChg   = !first && st.sig.config !== localSig;
    const remoteChg  = !!r && st.files[name]?.md5 !== r.md5;
    let known = r, sig = localSig;

    const takeRemote = r && ((first && !hasLocal) || (remoteChg && !localChg && !first));
    const pushLocal  = hasLocal && (!r || localChg || (first && this.getDevice() === 'pc' && remoteChg));
    if (takeRemote) {
      const c = await this._downloadJson(r.id);
      if (c.estudio && Object.keys(c.estudio).length) localStorage.setItem('estudio_perfil', JSON.stringify(c.estudio));
      if (c.transcripcionServicio) localStorage.setItem('transcripcion_servicio', c.transcripcionServicio);
      if (c.transcripcionIdioma)   localStorage.setItem('transcripcion_idioma',   c.transcripcionIdioma);
      if (typeof Estudio !== 'undefined') Estudio.load();
      sig = this._hash(JSON.stringify({ estudio: this._ls('estudio_perfil', {}), transcripcionServicio: localStorage.getItem('transcripcion_servicio') || '', transcripcionIdioma: localStorage.getItem('transcripcion_idioma') || '' }));
      log('  perfil del estudio: ↓');
    } else if (pushLocal) {
      known = await this._putSyncFile(name, Object.assign({ v: 3, updatedAt: new Date().toISOString(), device: this.getDevice() }, localObj), dirId, r);
      remote[name] = known;
      log('  perfil del estudio: ↑');
    }
    const st2 = this._state();
    st2.files[name] = known ? { id: known.id, md5: known.md5 } : undefined;
    st2.sig.config  = sig;
    this._saveState(st2);
  },

  /* ── Binarios: fotos, audios, archivos, firmas ── */

  async _eventFolder(eventId, rootId, ctx) {
    if (ctx.folders[eventId]) return ctx.folders[eventId];
    const filesId = await this._folder('files', this.FILES_DIR, rootId);
    const ev = ctx.events[eventId];
    const p  = ev && ev.projectId ? ctx.projects[ev.projectId] : null;
    const pName = p ? this._safe(((p.referencia ? p.referencia + ' ' : '') + (p.nombre || p.name || 'Proyecto'))) + ' [' + this._id8(p.id) + ']' : 'SIN PROYECTO';
    const pId   = await this._folder('pr:' + (p ? p.id : 'none'), pName, filesId);
    const eName = ev ? this._safe((ev.date || 'sin-fecha') + ' ' + (ev.title || 'Evento')) + ' [' + this._id8(ev.id) + ']' : 'SIN EVENTO [' + this._id8(eventId) + ']';
    const eId   = await this._folder('ev:' + (eventId || 'none'), eName, pId);
    ctx.folders[eventId] = eId;
    return eId;
  },

  _blobName(store, rec) {
    const stamp = (rec.createdAt || '').replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
    const tail  = '_' + this._id8(rec.id) + '.' + this._ext(rec, store);
    if (store === 'files' && rec.name) return this._safe(rec.name.replace(/\.[^.]*$/, '')) + '_' + this._id8(rec.id) + (/\.[^.]+$/.test(rec.name) ? rec.name.match(/\.[^.]+$/)[0] : '.' + this._ext(rec, store));
    return (store === 'media' ? ((rec.type || '').includes('video') ? 'video_' : 'foto_') : store === 'audios' ? 'audio_' : 'archivo_') + stamp + tail;
  },

  _meta(store, rec, rev, fileId) {
    const m = {}; for (const k in rec) if (k !== 'dataUrl') m[k] = rec[k];
    m.store = store; m.rev = rev; m.mime = this._mime(rec); if (fileId) m.fileId = fileId; else delete m.fileId;
    delete m.driveFileId;
    return m;
  },
  _localFromMeta(meta, dataUrl) {
    const r = {}; for (const k in meta) if (k !== 'store' && k !== 'rev' && k !== 'fileId' && k !== 'mime') r[k] = meta[k];
    if (meta.fileId) r.driveFileId = meta.fileId;
    if (dataUrl) r.dataUrl = dataUrl;
    return r;
  },

  async _syncBlobs(rootId, dirId, remote, sum, log) {
    const name = 'media_index.json';
    const st = this._state();

    // Claves reales de la BD (pueden ser numéricas en datos antiguos): texto → clave original
    const km = {};
    for (const s of this.BLOB_STORES) { km[s] = {}; for (const k of await DB.keys(s)) km[s][String(k)] = k; }
    // Autorreparación: todo binario local que no conste como sincronizado queda pendiente de subir
    {
      const known = this._ls('sync3_blobmeta', {}), d = this._dirty(); let add = 0;
      for (const s of this.BLOB_STORES) for (const id in km[s]) if (!known[id] && !d[s + '|' + id]) { d[s + '|' + id] = 1; add++; }
      if (add) this._lsSet('sync3_dirty', d);
    }

    const isBlobKey = k => this.BLOB_STORES.includes(k.split('|')[0]);
    let dirtyKeys = Object.keys(this._dirty()).filter(isBlobKey);
    log('  pendientes de subir: ' + dirtyKeys.length + ' · en este dispositivo: ' + (await Promise.all(this.BLOB_STORES.map(async s => s + ' ' + (await DB.keys(s)).length))).join(', '));
    const tombKeys = Object.keys(this._tombs()).filter(isBlobKey);
    let r = remote[name];
    if (!dirtyKeys.length && !tombKeys.length && (!r || st.files[name]?.md5 === r.md5)) {
      if (this._subs.length) await this._verifyBlobs(r, km, log);     // sincronización manual: comprobar contra Drive qué hay realmente
      return;
    }

    let index = r ? ((await this._downloadJson(r.id)).records || {}) : {};
    let changed = false, sinceSave = 0;
    const cache = this._ls('sync3_blobmeta', {});
    const ctx = { folders: {}, events: {}, projects: {} };
    for (const e of await DB.getAll('events'))   ctx.events[e.id] = e;
    for (const p of await DB.getAll('projects')) ctx.projects[p.id] = p;

    const saveIndex = async () => {
      for (let i = 0; ; i++) {
        try {
          r = await this._putSyncFile(name, { v: 3, updatedAt: new Date().toISOString(), device: this.getDevice(), records: index }, dirId, r);
          remote[name] = r; changed = false; sinceSave = 0;
          const s3 = this._state(); s3.files[name] = { id: r.id, md5: r.md5 }; this._saveState(s3);
          this._lsSet('sync3_blobmeta', cache);
          return;
        } catch (e) {
          if (!e.conflict || i >= 3) throw e;                   // otro dispositivo escribió el índice: fusionar y reintentar
          Object.assign(remote, await this._remoteFiles(dirId)); r = remote[name];
          const fresh = r ? ((await this._downloadJson(r.id)).records || {}) : {};
          for (const id in fresh) if (!index[id] || this._ts(fresh[id]) > this._ts(index[id])) index[id] = fresh[id];
        }
      }
    };

    /* A) local → Drive */
    let n = 0, unreadable = 0;
    for (const key of dirtyKeys) {
      const [store, id] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
      const undirty = () => { const d = this._dirty(); delete d[key]; this._lsSet('sync3_dirty', d); };
      try {
        const rec = id in km[store] ? await DB.get(store, km[store][id]) : null;
        if (!rec) { undirty(); unreadable++; continue; }
        const R = index[id];
        if (R && this._ts(R) > this._ts(rec)) { undirty(); continue; }            // Drive tiene algo más nuevo: lo resuelve el paso C
        const rev = this._rev(rec.dataUrl);
        let fileId = R && !R._deleted ? R.fileId : undefined;
        if (rec.dataUrl && (!fileId || R.rev !== rev)) {
          const blob = await this._dataUrlToBlob(rec.dataUrl, this._mime(rec));
          let up;
          try { up = await this._upload(this._blobName(store, rec), blob, await this._eventFolder(rec.eventId, rootId, ctx), fileId); }
          catch (e) {
            if (e.status !== 404) throw e;                      // carpeta o archivo eliminados a mano en Drive: recrear
            this._forgetIds(['files', 'pr:', 'ev:']); ctx.folders = {};
            up = await this._upload(this._blobName(store, rec), blob, await this._eventFolder(rec.eventId, rootId, ctx), undefined);
          }
          fileId = up.id; sum.blobUp++; sinceSave++;
          log('  ↑ ' + this._blobName(store, rec) + ' (' + (++n) + '/' + dirtyKeys.length + ')');
          this.setStatus('syncing', 'Subiendo ' + n + ' de ' + dirtyKeys.length + '…');
        }
        index[id] = this._meta(store, rec, rev, fileId);
        cache[id] = (rec.updatedAt || '') + '|' + rev;
        changed = true;
        if (sinceSave >= 10) await saveIndex();                 // punto de control: una subida interrumpida no pierde lo ya hecho
        undirty();
      } catch (e) {
        if (/^AUTH/.test(e.message) || e.conflict) throw e;
        sum.blobErr++; console.warn('[DriveCore] subida', key, e.message); log('  ⚠️ ' + key + ': ' + e.message);
      }
    }

    if (unreadable) log('  ⚠️ ' + unreadable + ' elementos marcados como pendientes ya no existen en este dispositivo');

    /* B) borrados locales → lápida en el índice + papelera de Drive */
    for (const key of tombKeys) {
      const id = key.slice(key.indexOf('|') + 1), store = key.slice(0, key.indexOf('|')), ts = this._tombs()[key];
      const R = index[id];
      if (R && !R._deleted && Date.parse(ts) >= this._ts(R)) {
        if (R.fileId) await this.api('PATCH', 'https://www.googleapis.com/drive/v3/files/' + R.fileId, { trashed: true }).catch(() => {});
        index[id] = { id, store, _deleted: true, updatedAt: ts }; changed = true; sum.removed++;
      }
      delete cache[id];
      const t = this._tombs(); delete t[key]; this._lsSet('sync3_tomb', t);
    }

    /* C) Drive → local */
    const wantBlobs = localStorage.getItem('sync3_download_blobs') !== '0';
    const have = {};
    for (const s of this.BLOB_STORES) have[s] = new Set((await DB.keys(s)).map(String));
    const realKey = (store, id) => (km[store] && id in km[store]) ? km[store][id] : id;
    const stillDirty = this._dirty();
    let failedDown = 0;
    for (const id in index) {
      const R = index[id], store = R.store;
      if (!this.BLOB_STORES.includes(store)) continue;
      try {
        if (R._deleted) {
          if (have[store].has(id)) { await this._rawDelete(store, realKey(store, id)); delete cache[id]; sum.removed++; }
          continue;
        }
        if (stillDirty[store + '|' + id]) continue;             // subida local fallida pendiente: no pisar
        const stamp = (R.updatedAt || '') + '|' + (R.rev || '');
        if (have[store].has(id) && cache[id] === stamp) continue;
        const L = have[store].has(id) ? await DB.get(store, realKey(store, id)) : null;
        if (L && this._ts(L) >= this._ts(R)) { cache[id] = (L.updatedAt || '') + '|' + this._rev(L.dataUrl); continue; }
        let dataUrl = L ? L.dataUrl : undefined;
        if (R.fileId && (!L || this._rev(L.dataUrl) !== R.rev)) {
          if (!wantBlobs && !L) continue;
          const res = await this.api('GET', 'https://www.googleapis.com/drive/v3/files/' + R.fileId + '?alt=media', null, { raw: true });
          dataUrl = await this._blobToDataUrl(await res.blob(), R.mime || (R.type || '').split(';')[0] || undefined);
          sum.blobDown++; log('  ↓ ' + this._blobName(store, R));
          this.setStatus('syncing', 'Descargando archivo ' + sum.blobDown + '…');
        }
        await this._rawPut(store, this._localFromMeta(R, dataUrl));
        cache[id] = stamp;
      } catch (e) {
        if (/^AUTH/.test(e.message)) throw e;
        failedDown++; sum.blobErr++; console.warn('[DriveCore] descarga', id, e.message); log('  ⚠️ ' + id + ': ' + e.message);
      }
    }

    if (changed) await saveIndex();
    else { const s4 = this._state(); if (r) s4.files[name] = { id: r.id, md5: r.md5 }; this._saveState(s4); this._lsSet('sync3_blobmeta', cache); }
    if (failedDown) this.recheckBlobs();                        // descargas fallidas: la próxima sincronización las reintenta
  },

  /* Obliga a repasar el índice de binarios en la próxima sincronización */
  recheckBlobs() { const s = this._state(); delete s.files['media_index.json']; this._saveState(s); },

  /* Comprobación real contra Drive (solo al pulsar el botón): qué consta en el índice y si los archivos existen */
  async _verifyBlobs(r, km, log) {
    try {
      if (!r) { log('  Verificación: en Drive todavía no hay índice de archivos (media_index.json)'); return; }
      const index = (await this._downloadJson(r.id)).records || {};
      const all = Object.values(index).filter(x => !x._deleted);
      const withFile = all.filter(x => x.fileId), noFile = all.filter(x => !x.fileId);
      log('  Verificación en Drive: ' + withFile.length + ' con archivo subido · ' + noFile.length + ' sin archivo (solo ficha)');
      const sample = withFile.length ? [withFile[0], withFile[withFile.length - 1]] : [];
      for (const x of sample) {
        try {
          const f = await this.api('GET', 'https://www.googleapis.com/drive/v3/files/' + x.fileId + '?fields=name,size,trashed');
          log('   · existe en Drive: ' + f.name + ' (' + Math.round((f.size || 0) / 1024) + ' KB)' + (f.trashed ? ' — EN LA PAPELERA' : ''));
        } catch (e) { log('   · ⚠️ no se encuentra en Drive el archivo ' + x.fileId + ': ' + e.message); }
      }
      if (noFile.length) {                                             // diagnóstico: cómo está guardado un registro sin binario
        const x = noFile[0], k = km[x.store] && km[x.store][String(x.id)];
        const rec = k !== undefined ? await DB.get(x.store, k) : null;
        if (rec) log('   · campos del registro local (' + x.store + '): ' + Object.keys(rec).map(f => {
          const v = rec[f], t = v === null ? 'null' : (typeof Blob !== 'undefined' && v instanceof Blob) ? 'Blob' : (v instanceof ArrayBuffer) ? 'ArrayBuffer' : Array.isArray(v) ? 'array' : typeof v;
          const n = typeof v === 'string' ? v.length : (v && (v.size || v.byteLength || v.length)) || '';
          return f + ':' + t + (n ? '[' + n + ']' : '') + (typeof v === 'string' && v.length > 200 ? '«' + v.slice(0, 22) + '…»' : '');
        }).join(', '));
        else log('   · el registro ' + x.id + ' (tipo de clave: ' + typeof x.id + ') no se puede leer en este dispositivo');
      }
    } catch (e) { log('  ⚠️ verificación: ' + e.message); }
  },

  /* ════════════════════════ disparadores ════════════════════════ */

  queue(ms) {
    clearTimeout(this._timer);
    if (!this.isConnected) return;
    this._timer = setTimeout(() => { this.sync().catch(e => console.warn('[DriveCore sync]', e.message)); }, ms || 8000);
  },

  _afterSync(sum) {
    if (!(sum.down || sum.blobDown || sum.removed) || typeof App === 'undefined') return;
    if (this.LIST_VIEWS.includes(App.currentView)) App.navigate(App.currentView);            // listas: refrescar
    else if (typeof Toast !== 'undefined') Toast.show('Datos actualizados desde Drive', 'success');   // formularios/detalle: no interrumpir
  },

  /* Compatibilidad con app.js (deleteProject/deleteEvent): el borrado ya queda registrado por el gancho de DB.delete */
  recordDeletion(type, id) {
    const store = { project: 'projects', event: 'events', contact: 'contacts', note: 'notes' }[type] || type;
    if (this.COLLECTIONS.includes(store) || this.BLOB_STORES.includes(store)) this._addTomb(store, id);
  },
  push(cb) { return this.sync(cb); },
  pull(cb) { return this.sync(cb); },
  queuePush() { this.queue(); },

  _hookDB() {
    if (this._hooked) return;
    const origPut = DB.put.bind(DB), origDel = DB.delete.bind(DB), self = this;
    if (typeof DB.putRaw !== 'function') {
      DB.putRaw = function (store, data) {
        return new Promise((resolve, reject) => {
          if (!data.id) data.id = crypto.randomUUID();
          try { const q = DB.tx(store, 'readwrite').put(data); q.onsuccess = () => resolve(data); q.onerror = () => reject(q.error); } catch (e) { reject(e); }
        });
      };
    }
    if (typeof DB.keys !== 'function') {
      DB.keys = function (store) {
        return new Promise((resolve, reject) => {
          try { const q = DB.tx(store).getAllKeys(); q.onsuccess = () => resolve(q.result || []); q.onerror = () => reject(q.error); } catch (e) { resolve([]); }
        });
      };
    }
    this._rawPut    = DB.putRaw.bind(DB);
    this._rawDelete = origDel;
    DB.put = async function (store, data) {
      const res = await origPut(store, data);
      if (self.BLOB_STORES.includes(store)) self._markDirty(store, res.id);
      else if (self.COLLECTIONS.includes(store)) { const t = self._tombs(); if (t[store + '|' + res.id]) { delete t[store + '|' + res.id]; self._lsSet('sync3_tomb', t); } }
      self.queue();
      return res;
    };
    DB.delete = async function (store, id) {
      await origDel(store, id);
      if (self.COLLECTIONS.includes(store) || self.BLOB_STORES.includes(store)) self._addTomb(store, id);
      self.queue();
    };
    this._hooked = true;
  },

  /* Migraciones locales de una sola vez */
  async _migrate() {
    // 1) registro de borrados del sistema anterior → lápidas
    const old = this._ls('sync_deleted', null);
    if (Array.isArray(old) && !localStorage.getItem('sync3_migrated_deleted')) {
      const t = this._tombs();
      for (const d of old) {
        const store = { project: 'projects', event: 'events' }[d.type];
        if (store && d.id && !t[store + '|' + d.id]) t[store + '|' + d.id] = new Date(d.ts || Date.now()).toISOString();
      }
      this._lsSet('sync3_tomb', t);
      localStorage.setItem('sync3_migrated_deleted', '1');
    }
    // 2) contactos importados con claves nombre/rol/empresa/telefono/notas → name/role/company/phone/notes (las que lee la app)
    let fixed = 0;
    for (const c of await DB.getAll('contacts')) {
      const n = DriveCore.normContact(c);
      if (n !== c) { await this._rawPut('contacts', n); fixed++; }
    }
    if (fixed && typeof App !== 'undefined' && App.currentView === 'agents') App.navigate('agents');
    return fixed;
  },

  normContact(c) {
    if (!c || c.name !== undefined || c.nombre === undefined) return c;
    const n = Object.assign({}, c, { name: c.nombre, role: c.rol || '', company: c.empresa || '', phone: c.telefono || '', notes: c.notas || '' });
    delete n.nombre; delete n.rol; delete n.empresa; delete n.telefono; delete n.notas;
    return n;
  },

  /* Copia de seguridad local completa (todas las tablas, con binarios) en un único JSON descargable */
  async exportBackup() {
    const parts = ['{"app":"ObraApp","v":3,"date":"' + new Date().toISOString() + '","stores":{'];
    const stores = [...this.COLLECTIONS, ...this.BLOB_STORES];
    for (let i = 0; i < stores.length; i++) {
      parts.push((i ? ',' : '') + JSON.stringify(stores[i]) + ':[');
      const keys = await DB.keys(stores[i]);
      for (let j = 0; j < keys.length; j++) parts.push((j ? ',' : '') + JSON.stringify(await DB.get(stores[i], keys[j])));
      parts.push(']');
    }
    parts.push('},"estudio":' + JSON.stringify(this._ls('estudio_perfil', {})) + '}');
    const blob = new Blob(parts, { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ObraApp-copia-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return blob.size;
  },

  /* ════════════════════════ arranque ════════════════════════ */

  async init() {
    this.loadConfig();
    for (let i = 0; i < 100 && !(typeof DB !== 'undefined' && DB.db); i++) await this._sleep(100);   // esperar a App.init → DB.open
    if (typeof DB === 'undefined' || !DB.db) { this.setStatus('error', 'Base de datos local no disponible'); return; }

    this._hookDB();                                              // siempre: los cambios hechos sin conexión quedan anotados
    try { await this._migrate(); } catch (e) { console.warn('[DriveCore] migración', e.message); }
    try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}              // que Android no purgue la BD

    const pending = localStorage.getItem('oauth_code_pending'); // vuelta de Google en web/móvil
    if (pending) {
      localStorage.removeItem('oauth_code_pending');
      try {
        const email = await this.handleCode(pending);
        if (typeof Toast !== 'undefined') Toast.show('Google Drive conectado' + (email ? ' como ' + email : ''), 'success');
      } catch (e) {
        if (typeof Toast !== 'undefined') Toast.show('No se pudo conectar Drive: ' + e.message, 'error');
      }
    }

    if (!this.isConnected) { this.setStatus('disconnected', 'Drive: no conectado'); return; }
    this._statusIdle();
    this.queue(1500);

    if (!this._listeners) {
      this._listeners = true;
      window.addEventListener('online', () => this.queue(1000));
      window.addEventListener('offline', () => this.setStatus('offline', 'Sin conexión — pendiente'));
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible' || !this.isConnected) return;
        const last = Date.parse(this._state().lastSync || 0) || 0;
        if (Date.now() - last > 5 * 60000) this.queue(500);
      });
    }
  },
};

/* ── Arranque y puentes de compatibilidad (solo en navegador) ── */
if (typeof window !== 'undefined') {
  window.DriveCore = DriveCore;
  window.addEventListener('DOMContentLoaded', () => setTimeout(() => DriveCore.init(), 300));

  /* Electron: main.js entrega aquí el código de autorización */
  window.__oauthCode = function (code) {
    DriveCore.handleCode(code)
      .then(email => {
        if (typeof Toast !== 'undefined') Toast.show('Google Drive conectado' + (email ? ' como ' + email : ''), 'success');
        if (typeof App !== 'undefined' && App.currentView === 'perfil') App.navigate('perfil');
        DriveCore.init();
      })
      .catch(e => { if (typeof Toast !== 'undefined') Toast.show('No se pudo conectar Drive: ' + e.message, 'error'); else alert(e.message); });
  };

  /* Nombres que usan app.js, app-ext.js, brand-init.js y drive-estudio.js */
  window.Sync = {
    get isConnected() { return DriveCore.isConnected; },
    push: cb => DriveCore.sync(cb),
    pull: cb => DriveCore.sync(cb),
    queuePush: () => DriveCore.queue(),
    recordDeletion: (t, i) => DriveCore.recordDeletion(t, i),
    getDeletions: () => Object.keys(DriveCore._tombs()),
  };
  window.DriveSync = {
    isConnected: () => DriveCore.isConnected,
    get userEmail() { return DriveCore.email; },
    api: (m, u, b) => DriveCore.api(m, u, b),
  };
  window.DriveDB = {
    CLIENT_ID: '', CLIENT_SECRET: '', accessToken: null,
    login() {
      return DriveCore.connect(this.CLIENT_ID, this.CLIENT_SECRET)
        .catch(e => { if (typeof Toast !== 'undefined') Toast.show(e.message, 'error'); else alert(e.message); });
    },
  };
}
if (typeof module !== 'undefined') module.exports = DriveCore;
