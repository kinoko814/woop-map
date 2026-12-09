// =============================================================
// Supabase 保存 (本番用)：ログイン・権限・保存・同時編集
// =============================================================
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../config.js';

let sbModule = null;
// 同じマップ・座標への初回アップロードも、DB の主キーで競合を検出する。
async function tileOverlayId(mapId, name) {
  const key = new TextEncoder().encode(`${mapId}/${name}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', key));
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function lib() {
  if (!sbModule) sbModule = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
  return sbModule;
}
/** viewKey を渡すと「リンクを知っている人だけ閲覧可」の鍵をヘッダーに載せる */
export async function makeClient(viewKey) {
  const { createClient } = await lib();
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: viewKey ? { headers: { 'x-map-key': viewKey } } : {},
    // ログインはこのブラウザに保存して自動更新（ログアウトするまで続く）。表示モード用は保存しない
    auth: viewKey
      ? { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'woopmap-view' }
      : { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'woopmap-auth' },
  });
}

// ---------- ログイン ----------
export async function currentUser(sb) {
  const { data } = await sb.auth.getSession();
  return data.session?.user || null;
}
export async function sendLoginMail(sb, email) {
  const { error } = await sb.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: location.origin + location.pathname + location.search },
  });
  if (error) throw error;
}

export async function signInWithPassword(sb, email, password) {
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;
}
export async function setPassword(sb, password) {
  const { error } = await sb.auth.updateUser({ password });
  if (error) throw error;
}
export async function verifyLoginCode(sb, email, token) {
  const { error } = await sb.auth.verifyOtp({ email, token, type: 'email' });
  if (error) throw error;
}

// ---------- マップ一覧 (ダッシュボード) ----------
export async function listMyMaps(sb) {
  const { data, error } = await sb.from('maps').select('id,name,x_min,x_max,z_min,z_max,created_at').order('created_at');
  if (error) throw error;
  return data;
}
export async function createMap(sb, name) {
  // id はこちらで決めて、作った行を読み返さない（データベースの設定が古くても作成できるように）
  const data = { id: crypto.randomUUID() };
  const { error } = await sb.from('maps').insert({ id: data.id, name });
  if (error) throw error;
  // トップに出すマップがまだ無ければ、最初に作ったマップをトップにする
  try { if (!(await homeMap(sb))) await sb.rpc('set_home_map', { m: data.id }); } catch (e) { /* 失敗しても作成自体は成功 */ }
  return data.id;
}
// サイトのトップに表示モードで出すマップ（{ id, view_key } か null）
export async function homeMap(sb) {
  const { data, error } = await sb.rpc('home_map');
  if (error) throw error;
  return (Array.isArray(data) ? data[0] : data) || null;
}

// ---------- 1枚のマップを扱うストア ----------
export class RemoteStore {
  constructor(sb, mapId, user) {
    this.kind = 'remote';
    this.sb = sb; this.mapId = mapId; this.user = user;
    this.clientId = Math.random().toString(36).slice(2);
    this.urlCache = new Map();
  }
  async init() {
    const { data, error } = await this.sb.from('maps').select('*').eq('id', this.mapId).single();
    if (error || !data) throw new Error('マップが見つからないか、権限がありません');
    this.map = data;
    this.role = null;
    if (this.user) {
      if (data.owner === this.user.id) this.role = 'admin';
      else {
        const { data: m } = await this.sb.from('map_members').select('role')
          .eq('map_id', this.mapId).eq('email', this.user.email.toLowerCase()).maybeSingle();
        this.role = m?.role || null;
      }
    }
    return this.map;
  }

  // ---- 地形 ----
  // lv1 = スーパーチャンクの代表値、lv0 = 個別チャンク（本データ data は必要な時だけ取得）
  async loadTerrainMeta(onProgress = () => {}) {
    const PAGE = 1000;
    const first = await this.sb.from('terrain_chunks').select('lv,cx,cz,u,pv', { count: 'exact' })
      .eq('map_id', this.mapId).order('lv').order('cx').order('cz').range(0, PAGE - 1);
    if (first.error) throw first.error;
    const rows = [...first.data];
    onProgress(rows.length);
    const total = first.count || first.data.length;
    if (total <= PAGE) return rows;

    // 2ページ目以降を4本並列で一括取得（通信ラウンドトリップを大幅削減）
    const ranges = [];
    for (let from = PAGE; from < total; from += PAGE) ranges.push([from, from + PAGE - 1]);
    for (let i = 0; i < ranges.length; i += 4) {
      const batch = ranges.slice(i, i + 4);
      const res = await Promise.all(batch.map(([f, t]) =>
        this.sb.from('terrain_chunks').select('lv,cx,cz,u,pv')
          .eq('map_id', this.mapId).order('lv').order('cx').order('cz').range(f, t)
      ));
      for (const { data, error } of res) { if (error) throw error; rows.push(...data); }
      onProgress(rows.length);
    }
    return rows;
  }
  async loadTerrainData(keys) {
    const { cxOf, czOf } = await import('../engine/terrain.js');
    return this.fetchRows(0, keys.map((k) => [cxOf(k), czOf(k)]), 'cx,cz,data');
  }
  async fetchRows(lv, list, cols = 'lv,cx,cz,u,data,pv') {
    const parts = [];
    for (let i = 0; i < list.length; i += 50) parts.push(list.slice(i, i + 50));
    const out = [];
    // 4本並列で取得
    for (let i = 0; i < parts.length; i += 4) {
      const res = await Promise.all(parts.slice(i, i + 4).map((part) => {
        const or = part.map(([cx, cz]) => `and(cx.eq.${cx},cz.eq.${cz})`).join(',');
        return this.sb.from('terrain_chunks').select(cols).eq('map_id', this.mapId).eq('lv', lv).or(or);
      }));
      for (const { data, error } of res) { if (error) throw error; out.push(...data); }
    }
    return out;
  }
  async saveRows(rows, onProgress = () => {}) {
    for (let i = 0; i < rows.length; i += 300) {
      const part = rows.slice(i, i + 300).map((r) => ({ ...r, map_id: this.mapId, updated_by: this.user?.id, updated_at: new Date().toISOString() }));
      const { error } = await this.sb.from('terrain_chunks').upsert(part);
      if (error) throw error;
      onProgress(Math.min(rows.length, i + 300));
    }
  }
  async deleteRows(lv, list) {
    for (let i = 0; i < list.length; i += 50) {
      const or = list.slice(i, i + 50).map(([cx, cz]) => `and(cx.eq.${cx},cz.eq.${cz})`).join(',');
      const { error } = await this.sb.from('terrain_chunks').delete().eq('map_id', this.mapId).eq('lv', lv).or(or);
      if (error) throw error;
    }
  }
  async deleteSupers(supers, SC) {
    for (let i = 0; i < supers.length; i += 500) {
      const part = supers.slice(i, i + 500);
      const { error } = await this.sb.rpc('delete_super_chunks', { m: this.mapId, sx: part.map((p) => p[0]), sz: part.map((p) => p[1]), sc: SC });
      if (error) throw error;
    }
  }

  // ---- 写真（駅・施設）：縮小して公開バケットへ ----
  async uploadPhoto(file) {
    const { imageToDataURL } = await import('../ui/dom.js');
    const dataUrl = await imageToDataURL(file, 1600, 'image/jpeg', 0.84);
    const blob = await (await fetch(dataUrl)).blob();
    const path = `${this.mapId}/${crypto.randomUUID()}.jpg`;
    const { error } = await this.sb.storage.from('photos').upload(path, blob, { contentType: 'image/jpeg' });
    if (error) throw error;
    return this.sb.storage.from('photos').getPublicUrl(path).data.publicUrl;
  }

  // ---- 図形（道路・交差点など） ----
  async listFeatures() {
    const PAGE = 1000;
    const first = await this.sb.from('features').select('id,kind,data', { count: 'exact' })
      .eq('map_id', this.mapId).order('id').range(0, PAGE - 1);
    if (first.error) throw first.error;
    const rows = [...first.data];
    const total = first.count || first.data.length;
    if (total <= PAGE) return rows;

    // 2ページ目以降を4本並列で一括取得
    const ranges = [];
    for (let from = PAGE; from < total; from += PAGE) ranges.push([from, from + PAGE - 1]);
    for (let i = 0; i < ranges.length; i += 4) {
      const batch = ranges.slice(i, i + 4);
      const res = await Promise.all(batch.map(([f, t]) =>
        this.sb.from('features').select('id,kind,data')
          .eq('map_id', this.mapId).order('id').range(f, t)
      ));
      for (const { data, error } of res) { if (error) throw error; rows.push(...data); }
    }
    return rows;
  }
  async saveFeatures(rows) {
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500).map((r) => ({ ...r, map_id: this.mapId, updated_at: new Date().toISOString() }));
      const { error } = await this.sb.from('features').upsert(part);
      if (error) throw error;
    }
  }
  async deleteFeatures(ids) {
    for (let i = 0; i < ids.length; i += 200) {
      const { error } = await this.sb.from('features').delete().eq('map_id', this.mapId).in('id', ids.slice(i, i + 200));
      if (error) throw error;
    }
  }

  // ---- 口コミ（駅・施設）----
  async listReviews(featureId) {
    const { data, error } = await this.sb.from('reviews').select('id,nickname,rating,body,created_at')
      .eq('map_id', this.mapId).eq('feature_id', featureId).order('created_at', { ascending: false }).limit(200);
    if (error) throw error;
    return data;
  }
  async addReview({ featureId, nickname, rating, body }) {
    const row = { id: crypto.randomUUID(), map_id: this.mapId, feature_id: featureId, nickname, rating, body };
    const { error } = await this.sb.from('reviews').insert(row);
    if (error) throw error;
    return { ...row, created_at: new Date().toISOString() };
  }
  async deleteReview(id) {
    const { error } = await this.sb.from('reviews').delete().eq('id', id).eq('map_id', this.mapId);
    if (error) throw error;
  }

  // ---- 画像レイヤー ----
  async listOverlays() {
    // 1回で取れるのは1000件までなので、何千枚あっても全部読むよう分けて取る
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await this.sb.from('overlays').select('*').eq('map_id', this.mapId).order('ord').order('id').range(from, from + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) break;
    }
    // 表示用のURLもまとめて発行（1枚ずつだと枚数が多いとき遅い）
    const need = [...new Set(rows.map((r) => r.path).filter((p) => !this.urlCache.has(p)))];
    for (let i = 0; i < need.length; i += 200) {
      const { data } = await this.sb.storage.from('overlays').createSignedUrls(need.slice(i, i + 200), 60 * 60 * 24);
      for (const d of data || []) if (d.signedUrl) this.urlCache.set(d.path, d.signedUrl);
    }
    return rows.map((r) => ({ ...r, url: this.urlCache.get(r.path) }));
  }
  async _withUrl(r) {
    if (!this.urlCache.has(r.path)) {
      const { data } = await this.sb.storage.from('overlays').createSignedUrl(r.path, 60 * 60 * 24);
      this.urlCache.set(r.path, data?.signedUrl);
    }
    return { ...r, url: this.urlCache.get(r.path) };
  }
  async addOverlay(file, meta) {
    const id = crypto.randomUUID();
    const ext = (file.name.split('.').pop() || 'png').toLowerCase();
    const path = `${this.mapId}/${id}.${ext}`;
    const up = await this.sb.storage.from('overlays').upload(path, file, { contentType: file.type });
    if (up.error) throw up.error;
    const row = { id, map_id: this.mapId, path, ...meta };
    const { error } = await this.sb.from('overlays').insert(row);
    if (error) throw error;
    return this._withUrl(row);
  }
  async _tileModifiedAt(row) {
    // 元ファイルの更新日時をオブジェクト名に保存する（既存の DB でも使える）。
    const stamp = row.path.match(/\.mtime-(-?\d+)\.[^/.]+$/);
    if (stamp && Number.isSafeInteger(Number(stamp[1]))) return Number(stamp[1]);

    // 旧形式は元日時が不明。アップロード日時を超えるファイルだけを採用する。
    const created = Date.parse(row.created_at);
    if (Number.isFinite(created)) return created;
    const slash = row.path.lastIndexOf('/');
    const name = row.path.slice(slash + 1);
    const { data, error } = await this.sb.storage.from('overlays').list(row.path.slice(0, slash), { search: name });
    if (error) throw error;
    const uploaded = Date.parse(data?.find((item) => item.name === name)?.created_at);
    if (!Number.isFinite(uploaded)) throw new Error('既存タイルのアップロード日時を確認できません');
    return uploaded;
  }
  async saveOverlayTile(file, meta, existing) {
    const modified = file.lastModified;
    if (!Number.isSafeInteger(modified)) throw new Error('画像の更新日時を確認できません');
    const table = () => this.sb.from('overlays');
    const findRow = async (column, value) => {
      const { data, error } = await table().select('*').eq('map_id', this.mapId).eq(column, value).limit(1).maybeSingle();
      if (error) throw error;
      return data;
    };
    const bucket = this.sb.storage.from('overlays');
    const discard = async (path) => {
      // この時点で画像はレイヤーから参照されていない。片付けの失敗は差し替え結果に影響しない。
      try {
        const { error } = await bucket.remove([path]);
        if (error) console.warn('背景画像の片付けに失敗しました', error);
      } catch (e) { console.warn('背景画像の片付けに失敗しました', e); }
      this.urlCache.delete(path);
    };

    // 共同編集者が削除・再作成した場合も、現在保存されている画像を基準にする。
    let old = existing && await findRow('id', existing.id);
    if (!old) old = await findRow('name', meta.name);
    let path;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (old && modified <= await this._tileModifiedAt(old)) {
        if (path) await discard(path);
        return { status: 'skipped', row: await this._withUrl(old) };
      }
      if (!path) {
        const ext = file.name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() || 'png';
        path = `${this.mapId}/${crypto.randomUUID()}.mtime-${modified}.${ext}`;
        const { error } = await bucket.upload(path, file, { contentType: file.type });
        if (error) throw error;
      }
      const id = old?.id || await tileOverlayId(this.mapId, meta.name);
      const write = old
        ? table().update({ path, ar: meta.ar }).eq('map_id', this.mapId).eq('id', id).eq('path', old.path)
        : table().insert({ ...meta, id, map_id: this.mapId, path });
      const { data, error } = await write.select('*').maybeSingle();
      if (error && (old || error.code !== '23505')) {
        // 入力・制約・権限エラーなら書き込み前に拒否された。通信結果が不明なときはファイルを残す。
        if (/^(22|23|42)/.test(error.code || '')) await discard(path);
        throw error;
      }
      if (data) {
        if (old) await discard(old.path);
        return { status: old ? 'replaced' : 'added', row: await this._withUrl(data) };
      }
      // 先に他の編集者が保存または削除した。現在の画像と更新日時を比較し直す。
      old = await findRow('id', id) || await findRow('name', meta.name);
    }
    await discard(path);
    throw new Error('タイルへの変更が続いています。もう一度お試しください');
  }
  async updateOverlay(id, patch) {
    const { error } = await this.sb.from('overlays').update(patch).eq('id', id);
    if (error) throw error;
  }
  async deleteOverlay(id) {
    const { data } = await this.sb.from('overlays').select('path').eq('id', id).single();
    await this.sb.from('overlays').delete().eq('id', id);
    if (data?.path) await this.sb.storage.from('overlays').remove([data.path]);
  }

  // ---- 同時編集 ----
  subscribe(h) {
    this.ready = false; this.queue = [];
    let joinedOnce = false;
    const ch = this.sb.channel(`map-${this.mapId}`, { config: { broadcast: { self: false }, presence: { key: this.clientId } } });
    ch.on('broadcast', { event: 'op' }, ({ payload }) => h.onOp?.(payload))
      .on('broadcast', { event: 'reload' }, ({ payload }) => h.onReload?.(payload.keys))
      .on('broadcast', { event: 'cursor' }, ({ payload }) => h.onPresence?.(payload.from, payload.state))
      .on('presence', { event: 'sync' }, () => h.onPeople?.(Object.values(ch.presenceState()).map((a) => a[0])))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'overlays', filter: `map_id=eq.${this.mapId}` }, () => h.onOverlays?.())
      .subscribe(async (st) => {
        if (st === 'SUBSCRIBED') {
          this.ready = true;
          // つながる前に送れなかった操作を送る
          const q = this.queue; this.queue = [];
          for (const op of q) this._send(op);
          // 切れてつながり直したときは、そのあいだのほかの人の変更を取り直す
          if (joinedOnce) h.onResync?.();
          joinedOnce = true;
          await ch.track({ email: this.user?.email, id: this.clientId });
        } else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') {
          this.ready = false;
        }
      });
    this.ch = ch;
  }
  sendOp(op) {
    if (!this.ready) { this.queue.push(op); return; }
    this._send(op);
  }
  _send(op) {
    // 大きすぎる変更は届かないことがあるので、「どれが変わったか」だけ送り、相手は保存されたものを読み込む
    if (op.t === 'feat' && JSON.stringify(op).length > 180000) {
      const del = op.changes.filter((c) => !c.after).map((c) => c.id);
      const ids = op.changes.filter((c) => c.after).map((c) => c.id);
      op = { t: 'featIds', ids, del };
    }
    this.ch?.send({ type: 'broadcast', event: 'op', payload: op });
  }
  /** id を指定して図形を読み込む（同時編集で取りこぼした分の取り直し） */
  async fetchFeatures(ids) {
    const rows = [];
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await this.sb.from('features').select('id,kind,data').eq('map_id', this.mapId).in('id', ids.slice(i, i + 200));
      if (error) throw error;
      rows.push(...data);
    }
    return rows;
  }
  sendReload(keys) { this.ch?.send({ type: 'broadcast', event: 'reload', payload: { keys } }); }
  trackPresence(state) { this.ch?.send({ type: 'broadcast', event: 'cursor', payload: { from: this.clientId, state } }); }

  // ---- 管理 ----
  async renameMap(name) {
    const { error } = await this.sb.from('maps').update({ name }).eq('id', this.mapId);
    if (error) throw error;
    this.map.name = name;
  }
  async setBounds(b) {
    const v = { x_min: Math.round(b.x0), x_max: Math.round(b.x1), z_min: Math.round(b.z0), z_max: Math.round(b.z1) };
    const { error } = await this.sb.from('maps').update(v).eq('id', this.mapId);
    if (error) throw error;
    Object.assign(this.map, v);
  }
  /** 表示モードを開いたときに最初に表示する地点 */
  async setStartView(x, z) {
    const v = { home_x: Math.round(x), home_z: Math.round(z) };
    const { error } = await this.sb.from('maps').update(v).eq('id', this.mapId);
    if (error) throw error;
    Object.assign(this.map, v);
  }
  async isHome() {
    const h = await homeMap(this.sb).catch(() => null);
    return h?.id === this.mapId;
  }
  async setHome() {
    const { error } = await this.sb.rpc('set_home_map', { m: this.mapId });
    if (error) throw error;
  }
  async regenerateViewKey() {
    const key = crypto.randomUUID().replace(/-/g, '');
    const { error } = await this.sb.from('maps').update({ view_key: key }).eq('id', this.mapId);
    if (error) throw error;
    this.map.view_key = key;
    return key;
  }
  async listMembers() {
    const { data, error } = await this.sb.from('map_members').select('email,role').eq('map_id', this.mapId).order('email');
    if (error) throw error;
    return data;
  }
  async addMember(email, role) {
    const { error } = await this.sb.from('map_members').upsert({ map_id: this.mapId, email: email.trim().toLowerCase(), role });
    if (error) throw error;
  }
  async removeMember(email) {
    const { error } = await this.sb.from('map_members').delete().eq('map_id', this.mapId).eq('email', email);
    if (error) throw error;
  }
  async signOut() { await this.sb.auth.signOut(); }
}
