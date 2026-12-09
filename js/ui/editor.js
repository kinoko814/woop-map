// =============================================================
// 編集モード
// =============================================================
import { h, icon, logo, toast, hideToast, colorFor, ask } from './dom.js';
import { coordsBox, zoomBox } from './chrome.js';
import { boundsOf, inside, sizeLabel } from '../bounds.js';
import { Terrain, T, T_NAMES, T_COLORS } from '../engine/terrain.js';
import { MapView, fmt, fmtDist } from '../engine/view.js';
import { OverlayLayer } from '../engine/overlays.js';
import { MapSession } from '../session.js';
import { Features } from '../engine/features.js';
import { RoadLayer } from '../engine/roadlayer.js';
import { createRoadTools } from './roadtool.js';
import { createShapeTools } from './shapetool.js';
import { createAddressTool } from './addrtool.js';
import { createBusTool } from './bustool.js';

const MAX_W = 5000;   // ペン最大 5km
const wFromSlider = (s) => Math.max(1, Math.round(Math.pow(MAX_W, s / 1000)));
const sliderFromW = (w) => Math.round((Math.log(Math.max(1, w)) / Math.log(MAX_W)) * 1000);

export async function startEditor(root, store, nav) {
  const map = store.map;
  const mb = boundsOf(map);
  const terrain = new Terrain({ bounds: mb });
  const features = new Features();
  const session = new MapSession(store, terrain, features);

  // ---------- 骨組み ----------
  const status = h('span', { class: 'status' }, '読み込み中…');
  const people = h('div', { class: 'people' });
  const undoBtn = h('button', { class: 'icon-btn', title: '元に戻す (Ctrl+Z)', disabled: true, onclick: () => session.undo() }, icon('undo'));
  const redoBtn = h('button', { class: 'icon-btn', title: 'やり直す (Ctrl+Shift+Z)', disabled: true, onclick: () => session.redo() }, icon('redo'));
  const saveBtn = h('button', { class: 'btn save-btn', title: '保存 (Ctrl+S)', onclick: () => saveNow() }, icon('save'), '保存');
  const top = h('div', { class: 'ed-top' },
    logo(), h('span', { class: 'mapname' }, map.name), h('span', { class: 'badge' }, '編集モード'),
    undoBtn, redoBtn, saveBtn, status,
    h('div', { class: 'spacer' }), people,
    h('button', { class: 'btn', onclick: () => nav('view') }, icon('view'), '表示'),
    store.role === 'admin' ? h('button', { class: 'btn', onclick: () => nav('admin') }, icon('settings'), '管理') : null,
    store.kind === 'remote' ? h('button', { class: 'icon-btn', title: 'ログアウト', onclick: async () => { await store.signOut(); location.reload(); } }, icon('logout')) : null,
  );
  const canvas = h('canvas');
  const wrap = h('div', { class: 'map-wrap' }, canvas);
  const body = h('div', { class: 'ed-body' }, wrap);
  root.replaceChildren(top, body);

  // 画像ファイルを地図にドラッグ＆ドロップすると、その場所に画像レイヤーとして追加
  const dropHint = h('div', { class: 'drop-hint', hidden: true }, h('div', {}, '画像をここにドロップすると、画像レイヤーとして追加します'));
  wrap.append(dropHint);
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let dragDepth = 0;
  wrap.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; dropHint.hidden = false; });
  wrap.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  wrap.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropHint.hidden = true; });
  wrap.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; dropHint.hidden = true;
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return toast('画像ファイル（PNG・JPG など）をドロップしてください');
    const r = canvas.getBoundingClientRect();
    await uploadImages(files, view.toWorld(e.clientX - r.left, e.clientY - r.top));
  });

  const view = new MapView(canvas, terrain);
  const overlays = new OverlayLayer(view);
  view.layers.push(overlays);
  const roadLayer = new RoadLayer(view, features);
  roadLayer.isWater = (x, z) => terrain.cell(x, z) === T.WATER;   // 川を海につなげて見せる
  roadLayer.edit = true;
  view.layers.push(roadLayer);
  view.fitAll();
  const rt = createRoadTools({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts() });
  const railT = createRoadTools({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts(), kind: 'rail' });
  const riverT = createRoadTools({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts(), kind: 'river' });
  const borderT = createRoadTools({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts(), kind: 'border' });
  const lineInsts = [rt, railT, riverT, borderT];
  const addrT = createAddressTool({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts(), borderT });
  const busT = createBusTool({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts() });
  const shapes = createShapeTools({ view, F: features, session, layer: roadLayer, refreshPanel: () => renderOpts(), store, roadTools: rt });
  view.layers.push({ draw: (c, v) => {
    if (st.tool === 'road' || st.tool === 'airport') rt.overlay.draw(c, v);
    if (st.tool === 'rail') railT.overlay.draw(c, v);
    if (st.tool === 'river') riverT.overlay.draw(c, v);
    if (st.tool === 'addr') addrT.overlay.draw(c, v);
    if (st.tool === 'bus') busT.overlay.draw(c, v);
    if (st.tool === 'select') { for (const i of lineInsts) i.overlay.draw(c, v); shapes.overlay.draw(c, v); }
    if (['building', 'area', 'station', 'poi', 'airport'].includes(st.tool)) shapes.overlay.draw(c, v);
  } });
  const validateAll = () => [rt.validate(), railT.validate(), riverT.validate(), borderT.validate(), addrT.validate(), busT.validate(), shapes.validate()].some(Boolean);
  const busy = () => lineInsts.some((i) => i.isBusy()) || shapes.isBusy();

  // ---------- 選択ツール：道路・鉄道・川・交差点・駅・建物・範囲・施設を選んで編集 ----------
  const selectTool = (() => {
    let active = null, press = null;
    const busyLine = () => lineInsts.find((i) => i.isBusy());
    const clearAll = (except) => { for (const i of lineInsts) if (i !== except) i.deselect(); if (except !== shapes) shapes.clear(); };
    const lineSel = () => lineInsts.find((i) => i.hasSelection());
    function pick(w, p) {
      const bs = busT.hitAt(p);
      if (bs) { clearAll(); setTool('bus'); busT.selectStop(bs); return; }
      const sh = shapes.hitAt(w, p);
      if (sh?.strong) { clearAll(shapes); shapes.selectShape(sh.f.id); return; }
      let best = null;
      for (const i of lineInsts) { const hit = i.hitAt(p); if (hit && (!best || hit.d < best.hit.d)) best = { i, hit }; }
      if (best) { clearAll(best.i); best.i.selectHit(best.hit); return; }
      if (sh) { clearAll(shapes); shapes.selectShape(sh.f.id); return; }
      clearAll(); renderOpts(); view.requestDraw();
    }
    return {
      cursor: 'default',
      down(w, e, p) {
        const b = busyLine();
        if (b) { active = b.editTool; return active.down(w, e, p); }
        const ls = lineSel();
        if (ls && ls.handleAt(p)) { active = ls.editTool; return active.down(w, e, p); }
        const k = shapes.selectedKind();
        if (k && shapes.handleAt(p, w)) { active = shapes.tools[k]; return active.down(w, e, p); }
        active = null; press = { p, x: view.x, z: view.z, moved: false };
      },
      move(w, e, p) {
        if (active) return active.move?.(w, e, p);
        if (!press) return;
        if (!press.moved && Math.hypot(p[0] - press.p[0], p[1] - press.p[1]) > 4) press.moved = true;
        if (press.moved) view.setView(press.x - (p[0] - press.p[0]) / view.scale, press.z - (p[1] - press.p[1]) / view.scale);
      },
      up(w, e, p) {
        if (active) { const a = active; active = null; a.up?.(w, e, p); renderOpts(); return; }
        const pr = press; press = null;
        if (pr && !pr.moved) pick(w, p);
      },
      hover(w, e, p) {
        const b = busyLine();
        if (b) return b.editTool.hover(w, e, p);
        const k = shapes.selectedKind();
        if (k) return shapes.tools[k].hover(w, e, p);
        const ls = lineSel();
        canvas.style.cursor = ls && ls.handleAt(p) ? 'grab' : 'default';
      },
      key(e) {
        const b = busyLine() || lineSel();
        if (b) return b.editTool.key(e);
        const k = shapes.selectedKind();
        if (k) return shapes.tools[k].key(e);
        return false;
      },
      deactivate() { const b = busyLine(); if (b) b.editTool.deactivate(); clearAll(); },
      renderPanel(box) {
        const b = busyLine() || lineSel();
        if (b) return b.renderPanel(box);
        const k = shapes.selectedKind();
        if (k) return shapes.renderPanel(box, k === 'area' || k === 'building' || k === 'station' || k === 'poi' ? k : 'building');
        box.replaceChildren(h('h3', {}, '選択'), h('div', { class: 'hint' },
          h('div', {}, '道路・鉄道・川・交差点・駅・建物・範囲・施設・バス停をクリックすると、選んで編集できます。'),
          h('div', {}, '選んだ道路は中間点をドラッグ、線の上の「＋」で中間点を追加、端の中間点から延ばすこともできます。'),
          h('div', {}, '何もない所をドラッグすると地図を動かせます。')));
      },
    };
  })();
  features.onChange = () => { view.requestDraw(); if (validateAll()) renderOpts(); };

  // ---------- 状態 ----------
  const st = { tool: 'hand', v: T.LAND, width: 20, penMode: 'free' };   // penMode: free=自由線 / line=直線
  let pointerW = null;   // 最後にマウスがあった地図上の位置（貼り付け・ドロップ用）
  const others = new Map();     // 他の編集者のカーソル

  session.onStatus = (s, msg) => {
    status.className = `status ${s}`;
    status.textContent = msg || { saved: '保存済み', unsaved: '未保存の変更あり', saving: '保存中…', busy: '処理中…', error: 'エラー' }[s];
    if (s === 'busy') toast(msg || '処理中…', 0); else hideToast();
  };
  session.onHistory = () => { undoBtn.disabled = !session.undoStack.length; redoBtn.disabled = !session.redoStack.length; };
  const undo = () => { if (busy()) return; session.undo().then(() => { validateAll(); renderOpts(); }); };
  const redo = () => { if (busy()) return; session.redo().then(() => { validateAll(); renderOpts(); }); };
  undoBtn.onclick = undo; redoBtn.onclick = redo;
  async function saveNow() {
    saveBtn.disabled = true;
    try {
      const ok = await session.saveNow();
      toast(ok ? '保存しました' : '保存に失敗しました。通信状態を確認してもう一度押してください', ok ? 1600 : 5000);
    } finally { saveBtn.disabled = false; }
  }
  window.addEventListener('beforeunload', (e) => { if (session.hasUnsaved) { e.preventDefault(); e.returnValue = ''; } });

  // ---------- ツール ----------
  let penPts = null, hoverW = null;
  let linePts = null;   // 直線モードで置いた角の点
  const tools = {
    hand: { pan: true, cursor: 'grab' },
    pen: {
      cursor: 'crosshair',
      down(w, e, p) {
        if (st.penMode === 'line') { linePress = p; return; }
        penPts = [round(w)]; view.requestDraw();
      },
      move(w, e, p) {
        if (st.penMode === 'line') { hoverW = lineSnap(w, e); view.requestDraw(); return; }
        const last = penPts[penPts.length - 1];
        const minD = Math.max(st.width * 0.15, view.mpp * 2, 0.5);
        if (Math.hypot(w[0] - last[0], w[1] - last[1]) >= minD) { penPts.push(round(w)); view.requestDraw(); }
        hoverW = w;
      },
      up(w, e, p) {
        if (st.penMode === 'line') {
          const pr = linePress; linePress = null;
          if (!pr || Math.hypot(p[0] - pr[0], p[1] - pr[1]) > 5) return;
          const q = lineSnap(w, e);
          const lastP = linePts?.[linePts.length - 1];
          if (lastP) {
            const [lx, ly] = view.toScreen(...lastP);
            // 最後の点をもう一度クリックで完了
            if (Math.hypot(lx - p[0], ly - p[1]) < 10) { finishLine(); return; }
          }
          linePts = linePts ? [...linePts, q] : [q];
          renderOpts(); view.requestDraw();
          return;
        }
        const last = penPts[penPts.length - 1];
        if (w[0] !== last[0] || w[1] !== last[1]) penPts.push(round(w));
        const op = { t: 'stroke', pts: penPts, w: st.width, v: st.v };
        session.doOp(op).finally(() => { penPts = null; view.requestDraw(); });
      },
      cancel() { penPts = null; view.requestDraw(); },
      hover(w, e) { hoverW = st.penMode === 'line' ? lineSnap(w, e) : w; view.requestDraw(); },
      key(e) {
        if (st.penMode !== 'line' || !linePts) return false;
        if (e.key === 'Enter') { finishLine(); return true; }
        if (e.key === 'Escape') { linePts = null; renderOpts(); view.requestDraw(); return true; }
        if (e.key === 'Backspace') { linePts = linePts.length > 1 ? linePts.slice(0, -1) : null; renderOpts(); view.requestDraw(); return true; }
        return false;
      },
      deactivate() { hoverW = null; finishLine(); },
    },
    fill: {
      cursor: 'cell',
      down(w) {
        const x = Math.floor(w[0]), z = Math.floor(w[1]);
        if (!inside(mb, x, z)) return toast('マップの範囲外です');
        session.doOp({ t: 'fill', x, z, v: st.v });
      },
    },
    image: imageTool(),
    road: rt.roadTool,
    rail: railT.roadTool,
    river: riverT.roadTool,
    addr: addrT.tool,
    bus: busT.tool,
    select: selectTool,
    station: shapes.tools.station,
    airport: shapes.tools.airport,
    building: shapes.tools.building,
    area: shapes.tools.area,
    poi: shapes.tools.poi,
  };
  // ---------- ペンの直線モード ----------
  let linePress = null;
  /** 1マスに吸着。Shift を押している間は 45 度刻みにそろえる */
  function lineSnap(w, e) {
    let q = [Math.round(w[0]), Math.round(w[1])];
    const last = linePts?.[linePts.length - 1];
    if (last && e?.shiftKey) {
      const dx = w[0] - last[0], dz = w[1] - last[1], L = Math.hypot(dx, dz);
      const a = Math.round(Math.atan2(dz, dx) / (Math.PI / 4)) * (Math.PI / 4);
      q = [Math.round(last[0] + Math.cos(a) * L), Math.round(last[1] + Math.sin(a) * L)];
    }
    return q;
  }
  function finishLine() {
    const pts = linePts; linePts = null;
    if (pts?.length) session.doOp({ t: 'stroke', pts: pts.length === 1 ? [pts[0], pts[0]] : pts, w: st.width, v: st.v }).finally(() => view.requestDraw());
    if (st.tool === 'pen') renderOpts();
    view.requestDraw();
  }
  function imageTool() {
    let drag = null;
    return {
      cursor: 'default',
      down(w, e, p) {
        const sel = overlays.selected;
        if (sel) {
          const hs = overlays.handles(sel);
          const i = hs.findIndex(([x, y]) => Math.abs(x - p[0]) < 10 && Math.abs(y - p[1]) < 10);
          if (i >= 0) {
            const opp = [[sel.x + sel.w, sel.z + sel.w * sel.ar], [sel.x, sel.z + sel.w * sel.ar], [sel.x, sel.z], [sel.x + sel.w, sel.z]][i];
            drag = { kind: 'resize', it: sel, corner: i, anchor: opp };
            return;
          }
        }
        const hit = overlays.hit(...w);
        overlays.selectedId = hit ? hit.id : null;
        renderOpts();
        if (hit) drag = { kind: 'move', it: hit, ox: w[0] - hit.x, oz: w[1] - hit.z };
        view.requestDraw();
      },
      move(w) {
        if (!drag) return;
        const it = drag.it;
        if (drag.kind === 'move') { it.x = Math.round(w[0] - drag.ox); it.z = Math.round(w[1] - drag.oz); }
        else {
          const [ax, az] = drag.anchor;
          const nw = Math.max(4, Math.max(Math.abs(w[0] - ax), Math.abs(w[1] - az) / it.ar));
          it.w = Math.round(nw * 100) / 100;
          const c = drag.corner;
          it.x = c === 0 || c === 3 ? ax - it.w : ax;
          it.z = c === 0 || c === 1 ? az - it.w * it.ar : az;
        }
        view.requestDraw(); syncFields();
      },
      up() {
        if (!drag) return;
        const { it } = drag; drag = null;
        saveOverlay(it, { x: it.x, z: it.z, w: it.w });
      },
      hover(w, e, p) {
        const sel = overlays.selected;
        let cur = 'default';
        if (sel) {
          const hs = overlays.handles(sel);
          const i = hs.findIndex(([x, y]) => Math.abs(x - p[0]) < 10 && Math.abs(y - p[1]) < 10);
          if (i >= 0) cur = i % 2 === 0 ? 'nwse-resize' : 'nesw-resize';
          else if (overlays.hit(...w) === sel) cur = 'move';
        }
        canvas.style.cursor = cur;
      },
    };
  }

  // ペンのプレビューとカーソル円、他の人のカーソル
  view.layers.push({
    draw(ctx, v) {
      ctx.save();
      // 縮小していて画像を隠しているときの案内
      if (overlays.zoomHidden > 0 && st.tool === 'image') {
        const t = `拡大すると画像が表示されます（この範囲に ${overlays.zoomHidden.toLocaleString('ja-JP')} 枚）`;
        ctx.font = '600 12px system-ui'; const tw = ctx.measureText(t).width;
        const x = v.w / 2 - tw / 2 - 10, y = v.h - 44;
        ctx.fillStyle = 'rgba(30,35,41,.78)'; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, tw + 20, 26, 13) : ctx.rect(x, y, tw + 20, 26); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(t, x + 10, y + 13.5); ctx.textBaseline = 'alphabetic';
      }
      const prevPts = penPts || (linePts ? (hoverW ? [...linePts, hoverW] : linePts) : null);
      if (prevPts) {
        const penPts = prevPts;
        ctx.strokeStyle = st.v === T.NONE ? 'rgba(233,235,238,.9)' : T_COLORS[st.v]; ctx.globalAlpha = 0.85;
        ctx.lineCap = ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(1, st.width * v.scale);
        ctx.beginPath();
        penPts.forEach((p, i) => { const [x, y] = v.toScreen(...p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
        if (penPts.length === 1) { const [x, y] = v.toScreen(...penPts[0]); ctx.lineTo(x + 0.01, y); }
        ctx.stroke();
        ctx.globalAlpha = 1; ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.lineWidth = 1; ctx.stroke();
      }
      if (st.tool === 'pen' && hoverW) {
        const [x, y] = v.toScreen(...hoverW);
        const r = Math.max(2, (st.width / 2) * v.scale);
        ctx.strokeStyle = 'rgba(30,35,41,.7)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
        ctx.font = '11px system-ui'; ctx.fillStyle = 'rgba(30,35,41,.8)';
        ctx.fillText(fmtDist(st.width), x + Math.min(r, 40) + 6, y - 6);
      }
      for (const o of others.values()) {
        if (performance.now() - o.t > 15000) continue;
        const [x, y] = v.toScreen(o.x, o.z);
        const col = colorFor(o.email);
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 4, y + 14); ctx.lineTo(x + 8, y + 9); ctx.lineTo(x + 14, y + 8); ctx.closePath(); ctx.fill();
        ctx.font = '11px system-ui';
        const label = (o.email || '').split('@')[0];
        const tw = ctx.measureText(label).width;
        ctx.fillRect(x + 12, y + 14, tw + 10, 18);
        ctx.fillStyle = '#fff'; ctx.fillText(label, x + 17, y + 27);
      }
      ctx.restore();
    },
  });

  // ---------- 左ツールバー ----------
  const toolDefs = [
    ['hand', 'hand', '移動 (H / Space+ドラッグ)'],
    ['select', 'cursor', '選択して編集 (V)'],
    ['pen', 'pen', 'ペン：水・陸・森 (B)'],
    ['fill', 'fill', '塗りつぶし (G)'],
    ['image', 'image', '画像レイヤー (I)'],
    ['road', 'road', '道路・交差点 (R)'],
    ['river', 'river', '川 (W)'],
    ['rail', 'train', '鉄道 (T)'],
    ['station', 'station', '駅 (S)'],
    ['airport', 'plane', '空港 (A)'],
    ['building', 'building', '建物 (K)'],
    ['area', 'lasso', '範囲：IC・JCT・公園・森・山 (J)'],
    ['poi', 'pin', '施設・名所 (P)'],
    ['bus', 'bus', 'バス停・バス路線 (U)'],
    ['addr', 'addr', '住所：境界線と地名 (L)'],
  ];
  const toolBtns = {};
  const toolbar = h('div', { class: 'toolbar' },
    ...toolDefs.map(([id, ic, tip]) => (toolBtns[id] = h('button', { class: 'icon-btn', title: tip, 'aria-label': tip, onclick: () => setTool(id) }, icon(ic)))),
  );
  const opts = h('div', { class: 'opts' });
  body.append(toolbar, opts, coordsBox(view), zoomBox(view));

  function setTool(id) {
    st.tool = id;
    Object.entries(toolBtns).forEach(([k, b]) => b.classList.toggle('on', k === id));
    view.setTool(tools[id]);
    overlays.enabled = true;
    if (id !== 'image') { overlays.selectedId = null; view.requestDraw(); }
    renderOpts();
  }

  // ---------- オプションパネル ----------
  let syncFields = () => {};
  function renderOpts() {
    syncFields = () => {};
    opts.style.display = '';
    if (st.tool === 'hand') {
      opts.replaceChildren(
        h('h3', {}, 'WOOP MAP 編集'),
        h('div', { class: 'muted', html:
          'ドラッグで移動、ホイール/ピンチで拡大縮小。<br>どのツールでも <b>Space+ドラッグ</b> または右ドラッグで移動できます。<br><br>' +
          '<b>選択（V）</b>で、描いたものをクリックして直せます。<br><br>① <b>画像レイヤー</b>でマイクラのマップ画像を読み込み<br>② <b>塗りつぶし</b>で全体を水や陸に<br>③ <b>ペン</b>で海岸線や森をなぞる<br>④ <b>道路・鉄道</b>で中間点を置きながら線を描く<br>⑤ <b>駅・空港・建物・範囲・施設</b>を置いていく<br>⑥ <b>住所</b>で境界線を引いて地名を付ける<br><br>' +
          `マップの範囲：${sizeLabel(mb)}（X ${mb.x0.toLocaleString()}〜${mb.x1.toLocaleString()} / Z ${mb.z0.toLocaleString()}〜${mb.z1.toLocaleString()}、1マス=1m）。範囲は管理画面で変更できます` }),
      );
      return;
    }
    if (st.tool === 'pen' || st.tool === 'fill') {
      const kinds = [T.LAND, T.WATER, T.FOREST, T.NONE];
      const chips = h('div', { class: 'chips' }, ...kinds.map((v) =>
        h('button', { class: `chip ${st.v === v ? 'on' : ''}`, onclick: () => { st.v = v; renderOpts(); } },
          h('span', { class: 'sw', style: { background: v === T.NONE ? 'repeating-linear-gradient(45deg,#e9ebee 0 4px,#fff 4px 8px)' : T_COLORS[v] } }),
          v === T.NONE ? '消しゴム' : T_NAMES[v])));
      const parts = [h('h3', {}, st.tool === 'pen' ? 'ペン' : '塗りつぶし'), h('label', { class: 'lbl' }, '種類'), chips];
      if (st.tool === 'pen') {
        parts.push(h('div', { class: 'row' }, h('label', { class: 'lbl' }, '描き方'),
          h('div', { class: 'seg' }, ...[['自由線', 'free'], ['直線', 'line']].map(([l, m]) => h('button', { class: st.penMode === m ? 'on' : '', onclick: () => { if (m !== st.penMode) { finishLine(); st.penMode = m; renderOpts(); view.requestDraw(); } } }, l)))));
        if (st.penMode === 'line') parts.push(h('div', { class: 'hint' },
          h('div', {}, 'クリックで角を置きながら、まっすぐな線で塗ります（海岸線などに）。点は1マスに吸着し、Shift を押すと45度刻みにそろいます。'),
          h('div', {}, '完了：Enter・最後の点をもう一度クリック　1つ戻す：Backspace　やめる：Esc'),
          linePts ? h('div', { class: 'btn-row', style: { marginTop: '8px' } },
            h('button', { class: 'btn primary', onclick: finishLine }, icon('check'), `完了（${linePts.length}点）`),
            h('button', { class: 'btn', onclick: () => { linePts = null; renderOpts(); view.requestDraw(); } }, icon('x'), 'やめる')) : null));
        const num = h('input', { type: 'number', min: 1, max: MAX_W, value: st.width });
        const rng = h('input', { type: 'range', min: 0, max: 1000, value: sliderFromW(st.width) });
        const setW = (w) => { st.width = Math.max(1, Math.min(MAX_W, Math.round(w))); num.value = st.width; rng.value = sliderFromW(st.width); view.requestDraw(); };
        rng.oninput = () => setW(wFromSlider(+rng.value));
        num.onchange = () => setW(+num.value || 1);
        parts.push(h('div', { class: 'row' }, h('label', { class: 'lbl' }, '太さ（メートル・最大 5km）'),
          h('div', { class: 'width-row' }, rng, num),
          h('div', { class: 'presets' }, ...[1, 5, 20, 100, 500, 1000, 5000].map((w) => h('button', { onclick: () => setW(w) }, fmtDist(w)))),
          h('div', { class: 'muted', style: { marginTop: '8px' } }, '[ と ] キーでも太さを変えられます。')));
        syncFields = () => setW(st.width);
      } else {
        parts.push(h('div', { class: 'muted', style: { marginTop: '12px' } },
          'クリックした場所とつながっている同じ種類の範囲を塗ります。マップ全体（最大100km四方）でも一瞬で塗れます。'));
      }
      opts.replaceChildren(...parts);
      return;
    }
    if (st.tool === 'image') renderImageOpts();
    if (st.tool === 'road') rt.renderPanel(opts);
    if (st.tool === 'rail') railT.renderPanel(opts);
    if (st.tool === 'river') riverT.renderPanel(opts);
    if (st.tool === 'addr') addrT.renderPanel(opts);
    if (st.tool === 'bus') busT.renderPanel(opts);
    if (st.tool === 'select') selectTool.renderPanel(opts);
    if (['building', 'area', 'station', 'poi', 'airport'].includes(st.tool)) shapes.renderPanel(opts, st.tool);
  }

  function renderImageOpts() {
    const file = h('input', { type: 'file', accept: 'image/*', multiple: true, style: { display: 'none' }, onchange: () => { const fs = [...file.files]; file.value = ''; if (fs.length) uploadImages(fs); } });
    const list = h('div', { class: 'layer-list' });
    const items = [...overlays.items].reverse();
    if (!items.length) list.append(h('div', { class: 'muted' }, 'まだ画像がありません。マイクラのマップMODで書き出した画像をアップロードしてください。'));
    for (const it of items) {
      list.append(h('div', { class: `layer ${overlays.selectedId === it.id ? 'on' : ''}`, onclick: () => { overlays.selectedId = it.id; renderOpts(); view.requestDraw(); } },
        h('img', { src: it.url, alt: '', loading: 'lazy' }),
        h('span', { class: 'nm' }, it.name || '画像'),
        h('button', { class: 'icon-btn', title: it.visible ? '非表示にする' : '表示する', onclick: (e) => { e.stopPropagation(); it.visible = !it.visible; saveOverlay(it, { visible: it.visible }); renderOpts(); view.requestDraw(); } }, icon(it.visible ? 'eye' : 'eyeoff')),
      ));
    }
    const parts = [h('h3', {}, '画像レイヤー'),
      h('button', { class: 'btn primary', style: { width: '100%', justifyContent: 'center' }, onclick: () => file.click() }, icon('upload'), '画像をアップロード'), file,
      h('div', { class: 'muted', style: { marginTop: '6px' } }, `画像は編集モードでだけ表示され、表示モードには出ません。縦横比は固定です。軽くするため、遠くから見ているときは表示せず、画面に画像が20枚くらい入るまで拡大すると表示します。${overlays.items.length ? `（全部で ${overlays.items.length.toLocaleString('ja-JP')} 枚）` : ''}`),
      h('div', { class: 'hint', style: { marginTop: '8px' } },
        h('div', {}, h('b', {}, 'JourneyMap のタイル画像'), 'は、ファイル名（例：0,0.png・-1,0.png）から自動で正しい座標に置きます。まとめて選ぶか、地図にドラッグ＆ドロップしてください。'),
        h('div', {}, '同じ座標のタイルは、元ファイルの更新日時が新しい場合だけ置き換えます。更新日時が未記録のタイルは、前回のアップロード日時を基準にします。')),
      list];
    const s = overlays.selected;
    if (s) {
      const fx = h('input', { type: 'number', step: 1 }), fz = h('input', { type: 'number', step: 1 }), fw = h('input', { type: 'number', step: 1, min: 1 });
      const op = h('input', { type: 'range', min: 5, max: 100, value: Math.round(s.opacity * 100) });
      const opl = h('span', { class: 'muted' });
      syncFields = () => {
        fx.value = Math.round(s.x); fz.value = Math.round(s.z); fw.value = Math.round(s.w * 100) / 100;
        opl.textContent = `${Math.round(s.opacity * 100)}%`;
      };
      syncFields();
      const commit = () => { s.x = +fx.value; s.z = +fz.value; s.w = Math.max(1, +fw.value); view.requestDraw(); saveOverlay(s, { x: s.x, z: s.z, w: s.w }); };
      fx.onchange = fz.onchange = fw.onchange = commit;
      op.oninput = () => { s.opacity = +op.value / 100; opl.textContent = `${op.value}%`; view.requestDraw(); };
      op.onchange = () => saveOverlay(s, { opacity: s.opacity });
      const idx = overlays.items.indexOf(s);
      parts.push(h('div', { class: 'row', style: { borderTop: '1px solid var(--line)', paddingTop: '12px' } },
        h('label', { class: 'lbl' }, `選択中：${s.name || '画像'}`),
        h('div', { class: 'grid2' },
          h('div', {}, h('label', {}, '左上 X'), fx), h('div', {}, h('label', {}, '左上 Z'), fz),
          h('div', {}, h('label', {}, '幅 (m)'), fw), h('div', {}, h('label', {}, '高さ (m)'), h('input', { type: 'text', disabled: true, value: fmt(s.w * s.ar) }))),
        h('div', { class: 'row' }, h('label', { class: 'lbl' }, '透明度 ', opl), op),
        h('div', { class: 'btn-row' },
          h('button', { class: 'btn', title: '画像の1ピクセルを1ブロック(1m)にする', onclick: () => { if (!s.img?.naturalWidth) return toast('拡大して画像を表示してから押してください'); s.w = s.img.naturalWidth; syncFields(); view.requestDraw(); saveOverlay(s, { w: s.w }); } }, '1px = 1ブロック'),
          h('button', { class: 'btn', onclick: () => { view.setView(s.x + s.w / 2, s.z + (s.w * s.ar) / 2, Math.min(view.w / s.w, view.h / (s.w * s.ar)) * 0.9); } }, 'ここへ移動'),
          h('button', { class: 'btn', disabled: idx >= overlays.items.length - 1, onclick: () => reorder(s, 1) }, icon('up'), '前面'),
          h('button', { class: 'btn', disabled: idx <= 0, onclick: () => reorder(s, -1) }, icon('down'), '背面'),
          h('button', { class: 'btn danger', onclick: () => removeOverlay(s) }, icon('trash'), '削除')),
        h('div', { class: 'muted', style: { marginTop: '8px' } }, '地図上で画像をドラッグすると移動、四隅をドラッグすると拡大縮小できます。'),
      ));
    }
    opts.replaceChildren(...parts);
  }

  /**
   * JourneyMap のタイル画像か（ファイル名が「X,Z」）。512m 四方ごとに書き出され、
   * 「0,0」は左上が (0,0)・右下が (511,511)、「-1,0」は左上が (-512,0) …
   */
  const TILE = 512;
  function parseTile(name) {
    const m = String(name || '').replace(/\.[a-z0-9]+$/i, '').match(/^\s*(-?\d+)\s*,\s*(-?\d+)\s*(?:\(\d+\))?\s*$/);
    return m ? { tx: +m[1], tz: +m[2] } : null;
  }
  // 一括アップロード中に別のドロップや共同編集の再読込が割り込まないようにする。
  let overlayQueue = Promise.resolve();
  function queueOverlayWork(work) {
    const next = overlayQueue.then(work);
    overlayQueue = next.catch((error) => console.error(error));
    return next;
  }
  let refreshQueued = false;
  function refreshOverlays() {
    if (refreshQueued) return overlayQueue;
    refreshQueued = true;
    return queueOverlayWork(async () => {
      refreshQueued = false;
      overlays.set(await store.listOverlays());
    });
  }
  function uploadImages(files, at = null) {
    return queueOverlayWork(() => placeImages(files, at)).catch(() => toast('画像のアップロードに失敗しました'));
  }
  async function placeImages(files, at) {
    files = [...files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    const placed = [];
    let tiles = 0, replaced = 0, skipped = 0, failed = 0;
    const byTile = new Map();
    for (const item of overlays.items) {
      const tile = parseTile(item.name);
      if (tile) byTile.set(`${tile.tx},${tile.tz}`, item);
    }
    const pending = new Map();   // 何百枚でも重くならないよう、まとめて反映
    const flush = () => {
      if (!pending.size) return;
      overlays.set([...overlays.items.filter((o) => !pending.has(o.id)), ...pending.values()]);
      pending.clear();
    };
    let nextOrd = (overlays.items.at(-1)?.ord ?? 0) + 1;
    let c = at || [view.x, view.z];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      toast(files.length > 1 ? `画像をアップロード中… ${i + 1}/${files.length}` : '画像を読み込み中…', 0);
      try {
        const url = URL.createObjectURL(f);
        const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; })
          .finally(() => URL.revokeObjectURL(url));
        const ar = img.naturalHeight / img.naturalWidth;
        const tile = parseTile(f.name);
        const layerSettings = { opacity: 0.5, visible: true, ord: nextOrd };
        let row;
        if (tile) {
          // タイル：左上が (X×512, Z×512)、幅 512m（画像の解像度に関係なく 1タイル = 512 ブロック）
          const name = `${tile.tx},${tile.tz}`;
          const meta = { ...layerSettings, name, x: tile.tx * TILE, z: tile.tz * TILE, w: TILE, ar };
          const existing = byTile.get(name);
          const result = await store.saveOverlayTile(f, meta, existing);
          row = result.row;
          byTile.set(name, row);
          if (existing && existing.id !== row.id) {
            pending.delete(existing.id);
            if (overlays.selectedId === existing.id) overlays.selectedId = row.id;
            overlays.set(overlays.items.filter((item) => item.id !== existing.id));
          }
          if (result.status === 'skipped') {
            if (existing?.path !== row.path) pending.set(row.id, row);
            skipped++;
            continue;
          }
          if (result.status === 'replaced') replaced++;
          tiles++;
        } else {
          const w = img.naturalWidth;
          const x = Math.round(c[0] - w / 2), z = Math.round(c[1] - (w * ar) / 2);
          row = await store.addOverlay(f, { ...layerSettings, name: f.name, x, z, w, ar });
          c = [c[0] + 40, c[1] + 40];
        }
        nextOrd = Math.max(nextOrd, row.ord + 1);
        pending.set(row.id, row);
        placed.push(row);
        if (pending.size >= 25) flush();
      } catch (e) { console.error(e); failed++; }
    }
    flush();
    hideToast();
    if (placed.length) {
      const last = placed[placed.length - 1];
      overlays.selectedId = last.id;
      if (st.tool !== 'image') setTool('image');
      renderOpts();
      // 追加した画像がすべて見えるよう、画像が表示される縮尺まで寄せる。
      const x0 = Math.min(...placed.map((o) => o.x)), z0 = Math.min(...placed.map((o) => o.z));
      const x1 = Math.max(...placed.map((o) => o.x + o.w)), z1 = Math.max(...placed.map((o) => o.z + o.w * o.ar));
      const minScale = Math.sqrt((view.w * view.h) / (18 * last.w * last.w * last.ar));
      view.setView((x0 + x1) / 2, (z0 + z1) / 2, Math.max(Math.min(view.w / (x1 - x0), view.h / (z1 - z0)) * 0.85, minScale));
    }
    const msg = [];
    if (tiles > replaced) msg.push(`JourneyMap のタイル ${tiles - replaced} 枚を座標どおりに配置しました`);
    if (replaced) msg.push(`タイル ${replaced} 枚を新しい画像に置き換えました`);
    if (placed.length - tiles > 0) msg.push(`画像 ${placed.length - tiles} 枚を配置しました（1px = 1ブロック）。位置は数値かドラッグで合わせてください`);
    if (skipped) msg.push(`更新日時が同じか古い ${skipped} 枚は既存のタイルを残しました`);
    if (failed) msg.push(`${failed} 枚は失敗しました`);
    toast(msg.join('。'), 4500);
  }
  async function saveOverlay(it, patch) { try { await store.updateOverlay(it.id, patch); } catch (e) { console.error(e); toast('画像の保存に失敗しました'); } }
  async function reorder(s, dir) {
    const arr = overlays.items; const i = arr.indexOf(s); const j = i + dir;
    if (j < 0 || j >= arr.length) return;
    const a = arr[i], b = arr[j];
    [a.ord, b.ord] = [b.ord, a.ord];
    if (a.ord === b.ord) a.ord += dir;
    overlays.set([...arr]);
    renderOpts();
    await Promise.all([saveOverlay(a, { ord: a.ord }), saveOverlay(b, { ord: b.ord })]);
  }
  async function removeOverlay(s) {
    if (!(await ask(`「${s.name || '画像'}」を削除しますか？`, '削除'))) return;
    await store.deleteOverlay(s.id);
    overlays.selectedId = null;
    overlays.set(overlays.items.filter((i) => i !== s));
    renderOpts();
  }
  overlays.onChange = () => { if (st.tool === 'image') renderOpts(); };

  // ---------- キーボード ----------
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveNow(); return; }
    const tag = e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    // 建物・範囲・施設のコピーと貼り付け
    if (mod && e.key.toLowerCase() === 'c' && shapes.copy()) { e.preventDefault(); toast('コピーしました。Ctrl+V でカーソルの位置に貼り付けます'); return; }
    if (mod && e.key.toLowerCase() === 'v' && shapes.clipKind()) {
      e.preventDefault();
      const k = shapes.clipKind();
      if (st.tool !== k && st.tool !== 'select') setTool(k);
      shapes.paste(pointerW);
      renderOpts();
      return;
    }
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (mod) return;
    if (tools[st.tool]?.key?.(e)) { e.preventDefault(); return; }
    const k = e.key.toLowerCase();
    if (k === 'h') setTool('hand');
    else if (k === 'b') setTool('pen');
    else if (k === 'g') setTool('fill');
    else if (k === 'i') setTool('image');
    else if (k === 'r') setTool('road');
    else if (k === 'j') setTool('area');
    else if (k === 't') setTool('rail');
    else if (k === 'v') setTool('select');
    else if (k === 'w') setTool('river');
    else if (k === 'l') setTool('addr');
    else if (k === 's') setTool('station');
    else if (k === 'a') setTool('airport');
    else if (k === 'k') setTool('building');
    else if (k === 'p') setTool('poi');
    else if (k === 'u') setTool('bus');
    else if (e.key === '[' || e.key === ']') { st.width = Math.max(1, Math.min(MAX_W, Math.round(st.width * (e.key === ']' ? 1.25 : 0.8)) + (e.key === ']' ? 1 : 0))); syncFields(); view.requestDraw(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && st.tool === 'image' && overlays.selected) removeOverlay(overlays.selected);
  });

  // ---------- 読み込みと同期 ----------
  setTool('hand');
  session.onStatus('busy', '地形を読み込み中…');
  try {
    await Promise.all([
      session.load((n) => session.onStatus('busy', `地形を読み込み中… ${n.toLocaleString()} チャンク`)),
      refreshOverlays(),
    ]);
    session.onStatus('saved');
  } catch (e) {
    console.error(e); session.onStatus('error', '読み込みに失敗しました');
  }
  view.resetCache();

  const renderPeople = (list) => {
    people.replaceChildren(...list.filter(Boolean).slice(0, 6).map((p) =>
      h('span', { title: p.email, style: { background: colorFor(p.email) } }, (p.email || '?')[0].toUpperCase())));
  };
  store.subscribe({
    onOp: (op) => session.applyRemote(op),
    onReload: (list) => session.reload(list),
    onResync: () => session.resync(),
    onOverlays: refreshOverlays,
    onPresence: (from, s) => {
      others.set(from, { ...s, t: performance.now() });
      view.requestDraw();
    },
    onPeople: (list) => renderPeople(list),
  });
  let lastSend = 0;
  { const pp = view.onPointerWorld; view.onPointerWorld = (w) => { pp(w); pointerW = w; }; }
  const prevPW = view.onPointerWorld;
  view.onPointerWorld = (w) => {
    prevPW(w);
    const now = performance.now();
    if (now - lastSend > 120) { lastSend = now; store.trackPresence({ email: store.user?.email, x: w[0], z: w[1] }); }
  };
  // 古いカーソルを消す
  setInterval(() => view.requestDraw(), 5000);
}

function round(w) { return [Math.round(w[0] * 4) / 4, Math.round(w[1] * 4) / 4]; }
