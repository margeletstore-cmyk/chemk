/*
 * CHEMK STRIKE — ИИ бота (навигация + «мозг»)
 *
 * Модуль не зависит от Three.js: игра передаёт ему треугольники карты в мировых координатах,
 * а он строит сетку проходимых точек, ищет путь (A*) и принимает решения как человек:
 *   - слышит выстрелы / шаги / прыжки и идёт проверять место ПРИБЛИЗИТЕЛЬНО (с ошибкой, растущей с расстоянием);
 *   - видит только в поле зрения и только по прямой видимости, реагирует не мгновенно;
 *   - хранит «догадку» о том, где игрок (belief): точность падает со временем;
 *   - когда потерял игрока — преследует по последней позиции и скорости, потом прочёсывает район;
 *   - без информации ходит по карте осмысленно (не там, где уже был), а не по кругу и не вдоль стен.
 *
 * Подключение в игре: <script src="code/bot-ai.js" defer></script>  → window.ChemkBotAI
 * Тест в Node: const AI = require('./bot-ai.js');
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ChemkBotAI = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TAU = Math.PI * 2;
  const angDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  /* ------------------------------------------------------------------ */
  /*  Пространственная сетка треугольников                              */
  /* ------------------------------------------------------------------ */
  function makeGrid(tris, minX, minZ, maxX, maxZ, cs) {
    const n = (tris.length / 9) | 0;
    const w = Math.max(1, Math.ceil((maxX - minX) / cs) + 1);
    const h = Math.max(1, Math.ceil((maxZ - minZ) / cs) + 1);
    const ranges = new Int32Array(n * 4);
    const start = new Int32Array(w * h + 1);
    for (let i = 0; i < n; i++) {
      const o = i * 9;
      const x0 = Math.min(tris[o], tris[o + 3], tris[o + 6]);
      const x1 = Math.max(tris[o], tris[o + 3], tris[o + 6]);
      const z0 = Math.min(tris[o + 2], tris[o + 5], tris[o + 8]);
      const z1 = Math.max(tris[o + 2], tris[o + 5], tris[o + 8]);
      const ix0 = clamp(Math.floor((x0 - minX) / cs), 0, w - 1);
      const ix1 = clamp(Math.floor((x1 - minX) / cs), 0, w - 1);
      const iz0 = clamp(Math.floor((z0 - minZ) / cs), 0, h - 1);
      const iz1 = clamp(Math.floor((z1 - minZ) / cs), 0, h - 1);
      ranges[i * 4] = ix0; ranges[i * 4 + 1] = ix1; ranges[i * 4 + 2] = iz0; ranges[i * 4 + 3] = iz1;
      for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) start[iz * w + ix + 1]++;
    }
    for (let k = 1; k < start.length; k++) start[k] += start[k - 1];
    const fill = start.slice(0, w * h);
    const items = new Int32Array(start[w * h]);
    for (let i = 0; i < n; i++) {
      const ix0 = ranges[i * 4], ix1 = ranges[i * 4 + 1], iz0 = ranges[i * 4 + 2], iz1 = ranges[i * 4 + 3];
      for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) items[fill[iz * w + ix]++] = i;
    }
    return { tris, n, w, h, minX, minZ, cs, start, items, mark: new Int32Array(Math.max(1, n)), stamp: 0 };
  }

  // Пересечение отрезка (O + t*D, t∈[0,1]) с треугольником (двусторонне). Возвращает t или -1.
  function segTri(tris, o, ox, oy, oz, dx, dy, dz) {
    const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
    const e1x = tris[o + 3] - ax, e1y = tris[o + 4] - ay, e1z = tris[o + 5] - az;
    const e2x = tris[o + 6] - ax, e2y = tris[o + 7] - ay, e2z = tris[o + 8] - az;
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -1e-10 && det < 1e-10) return -1;
    const inv = 1 / det;
    const tx = ox - ax, ty = oy - ay, tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) return -1;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) return -1;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    return t >= 0 && t <= 1 ? t : -1;
  }

  // Запрос отрезка по сетке (проход DDA по ячейкам). any=true — вернуть первое попадание.
  function segQuery(g, x0, y0, z0, x1, y1, z1, any) {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const st = ++g.stamp, tris = g.tris, w = g.w, h = g.h, cs = g.cs;
    const fx = (x0 - g.minX) / cs, fz = (z0 - g.minZ) / cs;
    const ex = (x1 - g.minX) / cs, ez = (z1 - g.minZ) / cs;
    let ix = Math.floor(fx), iz = Math.floor(fz);
    const eix = Math.floor(ex), eiz = Math.floor(ez);
    const ddx = ex - fx, ddz = ez - fz;
    const sx = ddx > 0 ? 1 : ddx < 0 ? -1 : 0, sz = ddz > 0 ? 1 : ddz < 0 ? -1 : 0;
    let tmx = sx > 0 ? (ix + 1 - fx) / ddx : sx < 0 ? (fx - ix) / -ddx : Infinity;
    let tmz = sz > 0 ? (iz + 1 - fz) / ddz : sz < 0 ? (fz - iz) / -ddz : Infinity;
    const tdx = sx ? 1 / Math.abs(ddx) : Infinity, tdz = sz ? 1 / Math.abs(ddz) : Infinity;
    let best = -1, guard = w + h + 8;
    for (;;) {
      if (ix >= 0 && ix < w && iz >= 0 && iz < h) {
        const c = iz * w + ix;
        for (let k = g.start[c], ke = g.start[c + 1]; k < ke; k++) {
          const i = g.items[k];
          if (g.mark[i] === st) continue;
          g.mark[i] = st;
          const t = segTri(tris, i * 9, x0, y0, z0, dx, dy, dz);
          if (t >= 0) { if (any) return t; if (best < 0 || t < best) best = t; }
        }
      }
      if ((ix === eix && iz === eiz) || --guard <= 0) break;
      if (tmx < tmz) { ix += sx; tmx += tdx; } else { iz += sz; tmz += tdz; }
    }
    return best;
  }

  /* ------------------------------------------------------------------ */
  /*  Мир: пол / стены / всё (для видимости)                             */
  /* ------------------------------------------------------------------ */
  const WALK_H = [0.55, 1.35];
  const WALK_OFF = [-0.22, 0, 0.22];

  class World {
    // data: { floor:Float32Array, wall:Float32Array, all:Float32Array, bounds:{minX,maxX,minY,maxY,minZ,maxZ} }
    constructor(data, params) {
      this.p = Object.assign({ maxStep: 0.42, maxDrop: 0.62, gridCell: 3, botMargin: 0.2 }, params || {});
      const b = (this.bounds = data.bounds), pad = 1, cs = this.p.gridCell;
      this.floorG = makeGrid(data.floor, b.minX - pad, b.minZ - pad, b.maxX + pad, b.maxZ + pad, cs);
      this.wallG = makeGrid(data.wall, b.minX - pad, b.minZ - pad, b.maxX + pad, b.maxZ + pad, cs);
      this.allG = makeGrid(data.all, b.minX - pad, b.minZ - pad, b.maxX + pad, b.maxZ + pad, cs);
    }

    // Все высоты пола в точке (по возрастанию, слитые в пределах 0.3 м).
    floorsAt(x, z, out) {
      out.length = 0;
      const g = this.floorG, t = g.tris;
      const ix = Math.floor((x - g.minX) / g.cs), iz = Math.floor((z - g.minZ) / g.cs);
      if (ix < 0 || ix >= g.w || iz < 0 || iz >= g.h) return out;
      const c = iz * g.w + ix;
      for (let k = g.start[c], ke = g.start[c + 1]; k < ke; k++) {
        const o = g.items[k] * 9;
        const y = triY(t, o, x, z);
        if (y !== null) out.push(y);
      }
      if (out.length > 1) {
        out.sort((a, b) => a - b);
        let m = 0;
        for (let i = 1; i < out.length; i++) {
          if (out[i] - out[m] < 0.3) out[m] = out[i]; else out[++m] = out[i];
        }
        out.length = m + 1;
      }
      return out;
    }

    // Высота пола под точкой: самый высокий пол не выше startY (как луч вниз в игре).
    floorBelow(x, z, startY) {
      const g = this.floorG, t = g.tris;
      const ix = Math.floor((x - g.minX) / g.cs), iz = Math.floor((z - g.minZ) / g.cs);
      if (ix < 0 || ix >= g.w || iz < 0 || iz >= g.h) return null;
      const c = iz * g.w + ix;
      let best = -Infinity;
      for (let k = g.start[c], ke = g.start[c + 1]; k < ke; k++) {
        const y = triY(t, g.items[k] * 9, x, z);
        if (y !== null && y <= startY + 1e-4 && y > best) best = y;
      }
      return best === -Infinity ? null : best;
    }

    wallBlocked(x0, y0, z0, x1, y1, z1) { return segQuery(this.wallG, x0, y0, z0, x1, y1, z1, true) >= 0; }
    // Прямая видимость: true, если между точками есть любая геометрия.
    losBlocked(x0, y0, z0, x1, y1, z1) { return segQuery(this.allG, x0, y0, z0, x1, y1, z1, true) >= 0; }

    // Аналог botCanMove из игры: можно ли сделать шаг из (x0,y0,z0) в (x1,z1). Возвращает высоту пола или null.
    canStep(x0, y0, z0, x1, z1, step, jump) {
      const p = this.p;
      const nf = this.floorBelow(x1, z1, y0 + p.maxStep + 0.15);
      if (nf === null || nf > y0 + p.maxStep || nf < y0 - p.maxDrop) return null;
      let dx = x1 - x0, dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      if (len < 1e-6) return null;
      dx /= len; dz /= len;
      const sx = -dz, sz = dx, reach = p.botMargin + step;
      for (let a = 0; a < 2; a++) {
        for (let b = 0; b < 3; b++) {
          const off = WALK_OFF[b];
          const ox = x0 + sx * off, oy = y0 + (jump || 0) + WALK_H[a], oz = z0 + sz * off;
          if (segQuery(this.wallG, ox, oy, oz, ox + dx * reach, oy, oz + dz * reach, true) >= 0) {
            if (!(nf > y0 + 0.04 && oy <= nf + 0.06)) return null;
          }
        }
      }
      return nf;
    }

    // Можно ли пройти прямой линией (пол без обрывов, стены не мешают). Возвращает высоту в конце или null.
    walkLine(x0, y0, z0, x1, z1, skipWalls) {
      const p = this.p;
      const dx = x1 - x0, dz = z1 - z0, len = Math.hypot(dx, dz);
      if (len < 1e-5) return y0;
      const n = Math.max(1, Math.ceil(len / 0.4));
      const ux = dx / len, uz = dz / len, sx = -uz, sz = ux;
      let y = y0, px = x0, pz = z0;
      for (let i = 1; i <= n; i++) {
        const qx = x0 + (dx * i) / n, qz = z0 + (dz * i) / n;
        const fy = this.floorBelow(qx, qz, y + p.maxStep + 0.15);
        if (fy === null || fy > y + p.maxStep || fy < y - p.maxDrop) return null;
        if (!skipWalls) {
          for (let a = 0; a < 2; a++) {
            for (let b = 0; b < 3; b++) {
              const off = WALK_OFF[b];
              const oy = y + WALK_H[a];
              const ox = px + sx * off, oz = pz + sz * off;
              const ex = qx + sx * off + ux * 0.3, ez = qz + sz * off + uz * 0.3;
              if (segQuery(this.wallG, ox, oy, oz, ex, oy, ez, true) >= 0) {
                if (!(fy > y + 0.04 && oy <= fy + 0.06)) return null;
              }
            }
          }
        }
        y = fy; px = qx; pz = qz;
      }
      return y;
    }
  }

  function triY(t, o, x, z) {
    const ax = t[o], az = t[o + 2], bx = t[o + 3], bz = t[o + 5], cx = t[o + 6], cz = t[o + 8];
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (d > -1e-9 && d < 1e-9) return null;
    const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const l3 = 1 - l1 - l2;
    if (l1 < -1e-4 || l2 < -1e-4 || l3 < -1e-4) return null;
    return l1 * t[o + 1] + l2 * t[o + 4] + l3 * t[o + 7];
  }

  /* ------------------------------------------------------------------ */
  /*  Навигационный граф                                                */
  /* ------------------------------------------------------------------ */
  class Nav {
    constructor(world, opts) {
      const o = (this.o = Object.assign({ cell: 1.25, radius: 0.5 }, opts || {}));
      this.world = world;
      const b = world.bounds, cs = o.cell;
      this.cs = cs; this.minX = b.minX; this.minZ = b.minZ;
      const w = (this.w = Math.max(1, Math.ceil((b.maxX - b.minX) / cs)));
      const h = (this.h = Math.max(1, Math.ceil((b.maxZ - b.minZ) / cs)));
      const nx = [], ny = [], nz = [], near = [];
      this.cellNodes = new Array(w * h).fill(null);
      const ys = [], R = o.radius;
      const dirs = [];
      for (let i = 0; i < 8; i++) dirs.push([Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)]);
      for (let iz = 0; iz < h; iz++) {
        for (let ix = 0; ix < w; ix++) {
          const x = b.minX + (ix + 0.5) * cs, z = b.minZ + (iz + 0.5) * cs;
          world.floorsAt(x, z, ys);
          for (let k = 0; k < ys.length; k++) {
            const y = ys[k];
            // место над головой
            if (world.losBlocked(x, y + 0.5, z, x, y + 1.7, z)) continue;
            // зазор от стен
            let bad = false;
            for (let d = 0; d < 8 && !bad; d++) {
              for (let a = 0; a < 2; a++) {
                const yy = y + (a ? 1.3 : 0.55);
                if (world.wallBlocked(x, yy, z, x + dirs[d][0] * R, yy, z + dirs[d][1] * R)) { bad = true; break; }
              }
            }
            if (bad) continue;
            // сколько стен рядом (для штрафа «прижимания» к стенам)
            let cnt = 0;
            for (let d = 0; d < 8; d++) if (world.wallBlocked(x, y + 0.9, z, x + dirs[d][0] * 1.1, y + 0.9, z + dirs[d][1] * 1.1)) cnt++;
            const id = nx.length;
            nx.push(x); ny.push(y); nz.push(z); near.push(cnt);
            const c = iz * w + ix;
            (this.cellNodes[c] || (this.cellNodes[c] = [])).push(id);
          }
        }
      }
      const n = (this.n = nx.length);
      this.x = Float32Array.from(nx); this.y = Float32Array.from(ny); this.z = Float32Array.from(nz);
      this.near = Uint8Array.from(near);

      // рёбра
      const from = [], to = [], cost = [];
      const addEdge = (a, b2, c) => { from.push(a); to.push(b2); cost.push(c); };
      for (let iz = 0; iz < h; iz++) {
        for (let ix = 0; ix < w; ix++) {
          const list = this.cellNodes[iz * w + ix];
          if (!list) continue;
          // обрабатываем 4 «вперёд» направления, обратные считаем по полу
          for (let dI = 0; dI < 4; dI++) {
            const dx = dI === 0 ? 1 : dI === 1 ? 1 : dI === 2 ? 0 : -1;
            const dz = dI === 0 ? 0 : dI === 1 ? 1 : dI === 2 ? 1 : 1;
            const jx = ix + dx, jz = iz + dz;
            if (jx < 0 || jx >= w || jz < 0 || jz >= h) continue;
            const list2 = this.cellNodes[jz * w + jx];
            if (!list2) continue;
            for (const a of list) {
              for (const b2 of list2) {
                if (Math.abs(this.y[a] - this.y[b2]) > 1.6) continue;
                const dist = Math.hypot(this.x[b2] - this.x[a], this.z[b2] - this.z[a]);
                const pen = 1 + (0.5 * (this.near[a] + this.near[b2])) / 16;
                const yEnd = world.walkLine(this.x[a], this.y[a], this.z[a], this.x[b2], this.z[b2], false);
                const fwdOk = yEnd !== null && Math.abs(yEnd - this.y[b2]) < 0.3;
                const ec = dist * pen + Math.abs(this.y[a] - this.y[b2]) * 0.3;
                if (fwdOk) addEdge(a, b2, ec);
                // обратное направление: сначала дёшево по полу, стены — только если прямое не прошло
                const yBack = world.walkLine(this.x[b2], this.y[b2], this.z[b2], this.x[a], this.z[a], true);
                if (yBack !== null && Math.abs(yBack - this.y[a]) < 0.3) {
                  if (fwdOk) addEdge(b2, a, ec);
                  else {
                    const yb2 = world.walkLine(this.x[b2], this.y[b2], this.z[b2], this.x[a], this.z[a], false);
                    if (yb2 !== null && Math.abs(yb2 - this.y[a]) < 0.3) addEdge(b2, a, ec);
                  }
                }
              }
            }
          }
        }
      }
      // CSR
      const m = from.length;
      this.adjStart = new Int32Array(n + 1);
      for (let i = 0; i < m; i++) this.adjStart[from[i] + 1]++;
      for (let i = 1; i <= n; i++) this.adjStart[i] += this.adjStart[i - 1];
      this.adjTo = new Int32Array(m); this.adjCost = new Float32Array(m);
      const fillp = this.adjStart.slice(0, n);
      for (let i = 0; i < m; i++) { const p = fillp[from[i]]++; this.adjTo[p] = to[i]; this.adjCost[p] = cost[i]; }
      this.edgeCount = m;

      // A*
      this._g = new Float32Array(n); this._gS = new Int32Array(n); this._cl = new Int32Array(n); this._par = new Int32Array(n);
      this._stamp = 0;
      this.penUntil = new Float32Array(n); this.penVal = new Float32Array(n);
      this.mainNodes = Array.from({ length: n }, (_, i) => i);
      this.mainSet = new Uint8Array(n).fill(1);
      this.comp = new Int32Array(n).fill(-1);
    }

    // Отметить «основную» связную область (куда можно дойти из seeds).
    markMain(seeds) {
      const n = this.n, comp = this.comp;
      comp.fill(-1);
      // неориентированная связность
      const rev = [];
      for (let i = 0; i < n; i++) rev.push(null);
      for (let a = 0; a < n; a++) for (let e = this.adjStart[a]; e < this.adjStart[a + 1]; e++) (rev[this.adjTo[e]] || (rev[this.adjTo[e]] = [])).push(a);
      const queue = [];
      let cid = 0;
      const visit = (s) => {
        if (s < 0 || comp[s] >= 0) return;
        comp[s] = cid; queue.length = 0; queue.push(s);
        for (let qi = 0; qi < queue.length; qi++) {
          const a = queue[qi];
          for (let e = this.adjStart[a]; e < this.adjStart[a + 1]; e++) { const t = this.adjTo[e]; if (comp[t] < 0) { comp[t] = cid; queue.push(t); } }
          const r = rev[a];
          if (r) for (const t of r) if (comp[t] < 0) { comp[t] = cid; queue.push(t); }
        }
      };
      const mainIds = new Set();
      for (const s of seeds) {
        const id = this.nearestNode(s.x, s.y, s.z, 2.5, 5);
        if (id >= 0) { if (comp[id] < 0) { visit(id); cid++; } mainIds.add(comp[id]); }
      }
      this.mainNodes = [];
      for (let i = 0; i < n; i++) if (mainIds.has(comp[i])) this.mainNodes.push(i);
      this.mainSet = new Uint8Array(n);
      for (const i of this.mainNodes) this.mainSet[i] = 1;
      return this.mainNodes.length;
    }

    nearestNode(x, y, z, maxDy, maxR) {
      const cs = this.cs, w = this.w, h = this.h;
      const cx = Math.floor((x - this.minX) / cs), cz = Math.floor((z - this.minZ) / cs);
      let best = -1, bd = Infinity;
      const R = maxR || 3;
      for (let r = 0; r <= R; r++) {
        for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            const ix = cx + dx, iz = cz + dz;
            if (ix < 0 || ix >= w || iz < 0 || iz >= h) continue;
            const list = this.cellNodes[iz * w + ix];
            if (!list) continue;
            for (const id of list) {
              const dy = this.y[id] - y;
              if (Math.abs(dy) > maxDy) continue;
              const d = (this.x[id] - x) ** 2 + (this.z[id] - z) ** 2 + (dy * 2) ** 2;
              if (d < bd) { bd = d; best = id; }
            }
          }
        }
        if (best >= 0 && r >= 1) break;
      }
      return best;
    }

    nodesNear(x, z, radius, out) {
      out.length = 0;
      const cs = this.cs, r = Math.ceil(radius / cs);
      const cx = Math.floor((x - this.minX) / cs), cz = Math.floor((z - this.minZ) / cs);
      for (let iz = cz - r; iz <= cz + r; iz++) {
        for (let ix = cx - r; ix <= cx + r; ix++) {
          if (ix < 0 || ix >= this.w || iz < 0 || iz >= this.h) continue;
          const list = this.cellNodes[iz * this.w + ix];
          if (!list) continue;
          for (const id of list) if ((this.x[id] - x) ** 2 + (this.z[id] - z) ** 2 <= radius * radius) out.push(id);
        }
      }
      return out;
    }

    penalize(id, value, until) { if (id >= 0) { this.penVal[id] = value; this.penUntil[id] = until; } }

    findPath(start, goal, now, routeBias, routeBiasScale) {
      if (start < 0 || goal < 0) return null;
      if (start === goal) return [start];
      const st = ++this._stamp, g = this._g, gS = this._gS, cl = this._cl, par = this._par;
      const hx = this.x, hy = this.y, hz = this.z;
      const heapF = [], heapI = [];
      const push = (f, i) => {
        let k = heapF.length; heapF.push(f); heapI.push(i);
        while (k > 0) { const p = (k - 1) >> 1; if (heapF[p] <= f) break; heapF[k] = heapF[p]; heapI[k] = heapI[p]; k = p; }
        heapF[k] = f; heapI[k] = i;
      };
      const pop = () => {
        const topI = heapI[0], lf = heapF.pop(), li = heapI.pop();
        const n = heapF.length;
        if (n > 0) {
          let k = 0;
          for (;;) {
            let c = 2 * k + 1;
            if (c >= n) break;
            if (c + 1 < n && heapF[c + 1] < heapF[c]) c++;
            if (heapF[c] >= lf) break;
            heapF[k] = heapF[c]; heapI[k] = heapI[c]; k = c;
          }
          heapF[k] = lf; heapI[k] = li;
        }
        return topI;
      };
      const gx = hx[goal], gy = hy[goal], gz = hz[goal];
      g[start] = 0; gS[start] = st; par[start] = -1;
      push(Math.hypot(hx[start] - gx, hy[start] - gy, hz[start] - gz), start);
      let guard = 40000;
      while (heapF.length && guard-- > 0) {
        const cur = pop();
        if (cl[cur] === st) continue;
        cl[cur] = st;
        if (cur === goal) {
          const path = [];
          for (let p = goal; p >= 0; p = par[p]) path.push(p);
          path.reverse();
          return path;
        }
        for (let e = this.adjStart[cur], ee = this.adjStart[cur + 1]; e < ee; e++) {
          const to = this.adjTo[e];
          if (cl[to] === st) continue;
          let c = this.adjCost[e];
          if (this.penUntil[to] > now) { if (this.penVal[to] >= 999) continue; c += this.penVal[to]; }
          if (routeBias && routeBiasScale > 0) c += routeBias[to] * routeBiasScale;
          const ng = g[cur] + c;
          if (gS[to] !== st || ng < g[to]) {
            g[to] = ng; gS[to] = st; par[to] = cur;
            push(ng + Math.hypot(hx[to] - gx, hy[to] - gy, hz[to] - gz), to);
          }
        }
      }
      return null;
    }
  }

  /* ------------------------------------------------------------------ */
  /*  «Мозг» бота                                                       */
  /* ------------------------------------------------------------------ */
  const SOUND_PRIO = { gunfire: 3, jump: 2, footsteps: 1 };

  class Brain {
    constructor(world, nav, opts) {
      this.world = world; this.nav = nav;
      const o = (this.o = Object.assign({
        rng: Math.random,
        approachDist: 20, retreatDist: 12,
        visionRange: 130, fov: 2.35, closeSense: 3.5,
        reactionMin: 0.28, reactionMax: 0.5,
        routeBiasScale: 1.2,
        intuition: { enabled: true, interval: 7.5, error: 9, radius: 20, conf: 0.4 },
      }, opts || {}));
      o.intuition = Object.assign({ enabled: true, interval: 7.5, error: 9, radius: 20, conf: 0.4 }, o.intuition || {});
      this.rng = o.rng;
      this.out = { mode: 'roam', dirX: 0, dirZ: 0, speed: 0, faceYaw: 0, visible: false, engaged: false, quiet: false, snap: null };
      this.visCell = 8;
      this.reset(null);
      this.routeBias = new Uint8Array(nav.n);
      for (let i = 0; i < this.routeBias.length; i++) this.routeBias[i] = this.rng() < 0.5 ? 0 : 1;
    }

    reset(me, t) {
      this.t = t || 0;
      this.mode = 'roam';
      this.me = me || { x: 0, y: 0, z: 0, yaw: 0 };
      this.belief = { x: 0, y: 0, z: 0, radius: 40, conf: 0, age: 99 };
      this.lastSeen = null;
      this.spotting = false; this.seenTimer = 0; this.reactNeed = 0.4; this.engaged = false; this.lostTimer = 0; this.visibleNow = false;
      this.sound = { x: 0, y: 0, z: 0, t: -99, prio: 0, fresh: false };
      this.goal = null; this.path = null; this.pathIdx = 0; this.goalSince = 0; this.lastRegoal = -99;
      this.objectiveGoal = null; this.objectiveReached = false; this.objectivePatrolLast = null; this.objectivePatrolHistory = []; this.objectiveUnavailableUntil = 0;
      this.searchList = []; this.pause = 0; this.pauseYaw = 0; this.modeT = 0;
      this.heading = { x: 0, z: 1 };
      this.strafeDir = this.rng() < 0.5 ? -1 : 1; this.strafeT = 0.5;
      this.stuckT = 0; this.stuckCount = 0; this.lastPos = null; this.lastSpeedCmd = 0; this.escapeT = 0; this.escX = 0; this.escZ = 0;
      this.nextIntuition = (this.t || 0) + 3 + this.rng() * 3;
      this.recentGoals = [];
      const nx = Math.ceil((this.world.bounds.maxX - this.world.bounds.minX) / this.visCell) + 2;
      const nz = Math.ceil((this.world.bounds.maxZ - this.world.bounds.minZ) / this.visCell) + 2;
      this.visW = nx; this.visH = nz; this.visit = new Float32Array(nx * nz).fill(-999);
      this.stats = { stuck: 0, replans: 0, goals: 0 };
      this._tmpList = [];
    }

    // Игрок умер/возродился: бот забывает, где он был.
    forget() {
      this.engaged = false; this.spotting = false; this.seenTimer = 0; this.lostTimer = 0; this.visibleNow = false;
      this.belief.conf = 0; this.belief.age = 99; this.lastSeen = null;
      this.sound.fresh = false; this.sound.prio = 0; this.sound.t = -99;
      if (this.mode === 'combat' || this.mode === 'chase' || this.mode === 'investigate') { this.mode = 'roam'; this.goal = null; this.path = null; }
    }

    // Лежит ли точка на проходимой сетке (для ограничения «обходных» шагов).
    onNav(x, y, z) { return this.nav.nearestNode(x, y, z, 1.0, 1) >= 0; }

    /* ---------- события ---------- */
    // Звук от игрока. src — настоящая позиция источника (ноги: feetY). dist — расстояние до бота.
    hear(type, sx, feetY, sz, dist, occluded) {
      const prio = SOUND_PRIO[type] || 1;
      const base = type === 'gunfire' ? 3 + 0.1 * dist : type === 'jump' ? 2.5 + 0.14 * dist : 2 + 0.16 * dist;
      const rr = Math.min(24, base * (occluded ? 1.5 : 1));
      const a = this.rng() * TAU, m = Math.sqrt(this.rng()) * rr;
      const px = sx + Math.cos(a) * m, pz = sz + Math.sin(a) * m;
      const s = this.sound;
      if (!(prio >= s.prio || this.t - s.t > 2.5)) return; // тихий звук не перебивает недавний громкий
      s.prio = prio;
      s.x = px; s.y = feetY; s.z = pz; s.t = this.t; s.fresh = true; s.radius = Math.max(rr, 3);
      const b = this.belief;
      b.x = px; b.y = feetY; b.z = pz; b.radius = Math.max(rr, 3); b.age = 0; b.conf = Math.min(1, 0.5 + prio * 0.15);
    }

    // Бота ранили: примерно понимает, откуда стреляли.
    damaged(px, feetY, pz) {
      const a = this.rng() * TAU, m = Math.sqrt(this.rng()) * 5;
      const x = px + Math.cos(a) * m, z = pz + Math.sin(a) * m;
      const s = this.sound;
      s.x = x; s.y = feetY; s.z = z; s.t = this.t; s.prio = 4; s.fresh = true; s.radius = 5;
      const b = this.belief;
      b.x = x; b.y = feetY; b.z = z; b.radius = 6; b.age = 0; b.conf = 1;
    }

    /* ---------- основной шаг ---------- */
    // me: {x,y(ноги),z,yaw,speed(м/с бега)}; player: {x,y(глаза),z,feetY,vx,vz}
    update(dt, me, player, t, objective) {
      this.t = t; this.me = me;
      const out = this.out;
      const nav = this.nav, world = this.world, rng = this.rng;
      this._markVisit(me.x, me.z, t);

      // догадка о положении игрока тускнеет
      const b = this.belief;
      b.age += dt; b.radius = Math.min(40, b.radius + dt * 1.0); b.conf *= Math.exp(-dt / 28);

      // «интуиция»: смутное понимание района, где игрок
      const intu = this.o.intuition;
      if (intu.enabled && t >= this.nextIntuition) {
        this.nextIntuition = t + intu.interval * (0.8 + 0.4 * rng());
        if (b.age > 4.5 && !this.visibleNow) {
          const G = 14;
          b.x = Math.round(player.x / G) * G + (rng() - 0.5) * 2 * intu.error;
          b.z = Math.round(player.z / G) * G + (rng() - 0.5) * 2 * intu.error;
          b.y = player.feetY; b.radius = intu.radius; b.conf = Math.max(b.conf, intu.conf); b.age = 2;
          if (!this.engaged && !this.spotting && (this.mode === 'objective' || this.mode === 'roam' || this.mode === 'search')) {
            this._startInvestigate(b.x, b.y, b.z, 1);
          }
        }
      }

      // обнаружение
      const vis = this._perceive(dt, me, player);
      const engagedNow = this.engaged && vis;

      // переходы режимов
      if (engagedNow) {
        if (this.mode !== 'combat') { this.mode = 'combat'; this.modeT = 0; this.path = null; }
      } else if (this.mode === 'combat' && !vis && this.lostTimer > 0.35) {
        this._startChase();
      } else if (!this.engaged && this.spotting && !vis && this.lostTimer > 0.35) {
        // мелькнуло и пропало — идём проверять
        this.spotting = false; this.seenTimer = 0;
        if (this.lastSeen) this._startInvestigate(this.lastSeen.x, this.lastSeen.y, this.lastSeen.z, 3);
      }

      // звук
      if (this.sound.fresh) {
        const s = this.sound; s.fresh = false;
        if (this.mode !== 'combat' && !this.spotting) {
          const d = Math.hypot(s.x - me.x, s.z - me.z);
          const can = this.mode === 'roam' || this.mode === 'search' || (this.mode === 'chase' && s.prio >= 3) || this.mode === 'investigate';
          if (can) {
            if (this.mode !== 'investigate') this._startInvestigate(s.x, s.y, s.z, s.prio);
            else if (this.goal && t - this.lastRegoal > 0.8 && Math.hypot(s.x - this.goal.rawX, s.z - this.goal.rawZ) > Math.max(7, 0.35 * d)) this._startInvestigate(s.x, s.y, s.z, s.prio);
          }
        }
      }

      this.modeT += dt;
      out.mode = this.mode; out.visible = vis; out.engaged = engagedNow; out.quiet = false; out.speed = 0; out.dirX = 0; out.dirZ = 0;
      out.faceYaw = me.yaw;

      if (this.escapeT > 0) {
        this.escapeT -= dt;
        out.dirX = this.escX; out.dirZ = this.escZ; out.speed = 1; out.faceYaw = Math.atan2(this.escX, this.escZ);
      } else if (this.spotting && !this.engaged && vis) {
        // заметил, но ещё «соображает» — поворачивается к игроку, замедляется
        out.faceYaw = Math.atan2(player.x - me.x, player.z - me.z);
        out.dirX = Math.sin(out.faceYaw); out.dirZ = Math.cos(out.faceYaw); out.speed = 0.2;
      } else if (this.mode === 'combat') this._combat(dt, me, player, out);
      else if (this.pause > 0) {
        this.pause -= dt;
        out.speed = 0; out.faceYaw = this.pauseYaw + Math.sin(this.pause * 7) * 0.9;
      } else if (this.mode === 'chase') this._doChase(dt, me, out);
      else if (this.mode === 'investigate') this._doInvestigate(dt, me, out);
      else if (this.mode === 'search') this._doSearch(dt, me, out);
      else if (objective && !this.engaged && !this.spotting) this._doObjective(dt, me, out, objective);
      else this._doRoam(dt, me, out);

      // вне сетки слишком долго — возвращаем на ближайшую проходимую точку
      out.snap = null;
      if (this.nav.nearestNode(me.x, me.y, me.z, 1.2, 2) < 0) this.offNavT = (this.offNavT || 0) + dt; else this.offNavT = 0;
      if (this.offNavT > 1.0) {
        this.offNavT = 0;
        const id = this.nav.nearestNode(me.x, me.y, me.z, 3, 6);
        if (id >= 0) { out.snap = { x: this.nav.x[id], y: this.nav.y[id], z: this.nav.z[id] }; this.path = null; this.goal = null; this.stats.snaps = (this.stats.snaps || 0) + 1; }
      }
      // застревание
      this._stuck(dt, me, out);
      if (out.speed > 0.05) { this.heading.x = out.dirX; this.heading.z = out.dirZ; }
      this.lastSpeedCmd = out.speed;
      return out;
    }

    /* ---------- восприятие ---------- */
    _perceive(dt, me, player) {
      const o = this.o, world = this.world;
      const ex = me.x, ey = me.y + 1.55, ez = me.z;
      const dx = player.x - ex, dz = player.z - ez, dy = player.y - ey;
      const d2 = Math.hypot(dx, dz), d3 = Math.hypot(dx, dy, dz);
      let visible = false;
      if (d3 <= o.visionRange) {
        const diff = Math.abs(angDiff(Math.atan2(dx, dz), me.yaw));
        if (diff <= o.fov / 2 || d2 < o.closeSense) {
          const k = Math.max(0, d3 - 0.35) / (d3 || 1);
          visible = !world.losBlocked(ex, ey, ez, ex + dx * k, ey + dy * k, ez + dz * k);
        }
      }
      this.visibleNow = visible;
      if (visible) {
        this.lostTimer = 0;
        if (!this.spotting) {
          this.spotting = true; this.seenTimer = 0;
          const suspicious = this.belief.age < 6 && this.belief.conf > 0.3;
          this.reactNeed = (o.reactionMin + this.rng() * (o.reactionMax - o.reactionMin)) * (suspicious ? 0.65 : 1) * (d3 < 12 ? 0.8 : 1);
        }
        this.seenTimer += dt;
        if (this.seenTimer >= this.reactNeed) this.engaged = true;
        this.lastSeen = { x: player.x, y: player.feetY, z: player.z, vx: player.vx || 0, vz: player.vz || 0, t: this.t };
        const b = this.belief; b.x = player.x; b.y = player.feetY; b.z = player.z; b.radius = 1; b.age = 0; b.conf = 1;
      } else {
        this.lostTimer += dt;
        if (this.lostTimer > 0.35 && !this.spotting) this.seenTimer = 0;
        if (this.lostTimer > 0.35 && this.engaged && this.mode !== 'combat') this.engaged = false;
      }
      return visible;
    }

    /* ---------- боевое поведение ---------- */
    _combat(dt, me, player, out) {
      const world = this.world, o = this.o;
      const dx = player.x - me.x, dz = player.z - me.z, D = Math.hypot(dx, dz) || 0.001;
      const fx = dx / D, fz = dz / D, sx = -fz, sz = fx;
      out.faceYaw = Math.atan2(dx, dz);
      this.strafeT -= dt;
      if (this.strafeT <= 0) { this.strafeDir *= -1; this.strafeT = 0.55 + this.rng() * 0.5; }
      const approach = D > o.approachDist ? 1 : D < o.retreatDist ? -1 : 0;
      const tryDir = (ax, st) => {
        let vx = fx * ax + sx * st, vz = fz * ax + sz * st;
        const l = Math.hypot(vx, vz);
        if (l < 1e-4) return null;
        vx /= l; vz /= l;
        const nf = world.canStep(me.x, me.y, me.z, me.x + vx * 0.6, me.z + vz * 0.6, 0.6, 0);
        if (nf === null) return null;
        // не уходим с проходимой сетки (иначе можно залезть на «выступ» без выхода)
        return this.nav.nearestNode(me.x + vx * 0.9, nf, me.z + vz * 0.9, 1.0, 1) >= 0 ? [vx, vz] : null;
      };
      const stAmt = D > o.approachDist ? 0.35 : 1;
      let r = tryDir(approach, this.strafeDir * stAmt);
      if (!r) { this.strafeDir *= -1; r = tryDir(approach, this.strafeDir * stAmt); }
      if (!r && approach !== 0) r = tryDir(approach, 0);
      if (!r && approach < 0) r = tryDir(0, this.strafeDir);
      if (r) { out.dirX = r[0]; out.dirZ = r[1]; out.speed = 1; return; }
      // упёрлись — пробуем обойти по пути (если игрок далеко)
      if (D > 6) {
        if (!this.goal || this.goal.kind !== 'player' || this.t - this.lastRegoal > 1.0) this._setGoal(player.x, player.feetY, player.z, 'player');
        const f = this._follow(me, out);
        out.faceYaw = Math.atan2(dx, dz);
        if (f) return;
      }
      out.speed = 0;
    }

    /* ---------- режимы ---------- */
    _startChase() {
      this.mode = 'chase'; this.modeT = 0; this.engaged = false; this.spotting = false; this.seenTimer = 0;
      const ls = this.lastSeen;
      let x, y, z;
      if (ls) {
        const sp = Math.hypot(ls.vx, ls.vz), lead = Math.min(1.6, 0.4 + sp * 0.25);
        x = ls.x + ls.vx * lead; z = ls.z + ls.vz * lead; y = ls.y;
      } else { x = this.belief.x; y = this.belief.y; z = this.belief.z; }
      if (!this._setGoal(x, y, z, 'chase') && ls) this._setGoal(ls.x, ls.y, ls.z, 'chase');
      if (!this.goal) this._startSearch(x, y, z, 10, 3);
    }

    _doChase(dt, me, out) {
      if (!this.goal) { this._startSearch(this.belief.x, this.belief.y, this.belief.z, 10, 3); return this._doSearch(dt, me, out); }
      const st = this._follow(me, out);
      if (st === 'arrived' || st === 'failed' || this.modeT > 7) {
        const c = this.lastSeen || this.belief;
        this._startSearch(c.x, c.y, c.z, 10, 3);
      }
    }

    _startInvestigate(x, y, z, prio) {
      this.mode = 'investigate'; this.modeT = 0; this.lastRegoal = this.t;
      if (!this._setGoal(x, y, z, 'sound')) { this.mode = 'roam'; return; }
    }

    _doInvestigate(dt, me, out) {
      if (!this.goal) { this.mode = 'roam'; return this._doRoam(dt, me, out); }
      const st = this._follow(me, out);
      if (st === 'arrived' || st === 'failed' || this.modeT > 14) {
        this._startSearch(this.goal ? this.goal.rawX : me.x, this.goal ? this.goal.y : me.y, this.goal ? this.goal.rawZ : me.z, 7, 2);
        if (st === 'arrived') { this.pause = 0.35; this.pauseYaw = me.yaw; }
      }
    }

    _startSearch(cx, cy, cz, radius, count) {
      this.mode = 'search'; this.modeT = 0; this.goal = null; this.path = null;
      const nav = this.nav, me = this.me, rng = this.rng, list = nav.nodesNear(cx, cz, radius, this._tmpList.slice());
      const chosen = [];
      const cand = list.filter((id) => nav.mainSet[id] && Math.abs(nav.y[id] - cy) < 3.2);
      for (let k = 0; k < 14 && chosen.length < count && cand.length; k++) {
        const id = cand[(rng() * cand.length) | 0];
        const d = Math.hypot(nav.x[id] - cx, nav.z[id] - cz);
        if (d < 3) continue;
        if (chosen.some((c) => Math.hypot(nav.x[c] - nav.x[id], nav.z[c] - nav.z[id]) < 5)) continue;
        chosen.push(id);
      }
      // ближайший первым
      chosen.sort((a, b) => Math.hypot(nav.x[a] - me.x, nav.z[a] - me.z) - Math.hypot(nav.x[b] - me.x, nav.z[b] - me.z));
      this.searchList = chosen;
      this.searchEnd = this.t + 12;
    }

    _doSearch(dt, me, out) {
      const nav = this.nav;
      if (!this.goal || this.goal.kind !== 'search') {
        if (!this.searchList.length || this.t > this.searchEnd) { this.mode = 'roam'; this.modeT = 0; this.goal = null; return this._doRoam(dt, me, out); }
        const id = this.searchList.shift();
        if (!this._setGoal(nav.x[id], nav.y[id], nav.z[id], 'search')) return this._doSearch(dt, me, out);
      }
      const st = this._follow(me, out);
      if (st === 'arrived' || st === 'failed') {
        this.goal = null;
        if (st === 'arrived') { this.pause = 0.3 + this.rng() * 0.3; this.pauseYaw = me.yaw + (this.rng() - 0.5) * 2; }
      }
    }

    _doObjective(dt, me, out, objective) {
      if (![objective.x, objective.y, objective.z].every(Number.isFinite)) return;
      const changed = !this.objectiveGoal ||
        Math.hypot(this.objectiveGoal.x - objective.x, this.objectiveGoal.z - objective.z) > 1.5;
      if (changed) {
        this.objectiveGoal = { x: objective.x, y: objective.y, z: objective.z };
        this.objectiveReached = false;
        this.objectivePatrolLast = null;
        this.objectivePatrolHistory = [];
        this.objectiveUnavailableUntil = 0;
        this.goal = null;
        this.path = null;
      }
      if (this.objectiveUnavailableUntil > this.t) {
        this.mode = 'roam';
        out.mode = this.mode;
        return this._doRoam(dt, me, out);
      }
      this.mode = 'objective';
      out.mode = this.mode;
      if (this.objectiveReached) {
        if (!this.goal || this.goal.kind !== 'objective-patrol') {
          if (!this._pickObjectivePatrolGoal(me, objective)) {
            if (!this._pickRoamGoal(me)) {
              out.speed = 0;
              out.faceYaw = me.yaw + Math.sin(this.t * 1.7) * 1.25;
              return;
            }
          }
        }
        const patrolState = this._follow(me, out);
        if (patrolState === 'arrived' || patrolState === 'failed') {
          this.goal = null;
          this.path = null;
          this.pause = 0.35 + this.rng() * 0.45;
          this.pauseYaw = me.yaw + (this.rng() - 0.5) * Math.PI * 2;
        }
        return;
      }
      if (!this.goal || this.goal.kind !== 'objective') {
        if (!this._setObjectiveGoal(me, objective)) {
          this.objectiveUnavailableUntil = this.t + 4;
          this.mode = 'roam';
          out.mode = this.mode;
          this._doRoam(dt, me, out);
          return;
        }
      }
      const state = this._follow(me, out);
      if (state === 'arrived') {
        this.objectiveReached = true;
        this.goal = null;
        this.path = null;
        out.speed = 0;
      } else if (state === 'failed') {
        this.goal = null;
        this.path = null;
        this.mode = 'roam';
      }
    }

    _setObjectiveGoal(me, objective) {
      if (this._setGoal(objective.x, objective.y, objective.z, 'objective')) return true;
      const nav = this.nav;
      const candidates = nav.nodesNear(objective.x, objective.z, 14, this._tmpList.slice())
        .filter((id) => nav.mainSet[id] && Math.abs(nav.y[id] - objective.y) < 3.2)
        .sort((a, b) =>
          Math.hypot(nav.x[a] - objective.x, nav.z[a] - objective.z) -
          Math.hypot(nav.x[b] - objective.x, nav.z[b] - objective.z));
      for (const id of candidates) {
        if (this._setGoal(nav.x[id], nav.y[id], nav.z[id], 'objective')) return true;
      }
      return false;
    }

    _pickObjectivePatrolGoal(me, objective) {
      const nav = this.nav;
      const candidates = nav.nodesNear(objective.x, objective.z, 7, this._tmpList.slice())
        .filter((id) => nav.mainSet[id] &&
          Math.abs(nav.y[id] - objective.y) < 3.2 &&
          Math.hypot(nav.x[id] - objective.x, nav.z[id] - objective.z) >= 2.5 &&
          Math.hypot(nav.x[id] - objective.x, nav.z[id] - objective.z) <= 5.5);
      if (!candidates.length) return false;
      const start = (this.rng() * candidates.length) | 0;
      for (let i = 0; i < candidates.length; i++) {
        const id = candidates[(start + i) % candidates.length];
        const x = nav.x[id], y = nav.y[id], z = nav.z[id];
        if (this.objectivePatrolLast && Math.hypot(x - this.objectivePatrolLast.x, z - this.objectivePatrolLast.z) < 3) continue;
        if (this.objectivePatrolHistory.some((point) => Math.hypot(x - point.x, z - point.z) < 4.5)) continue;
        if (Math.hypot(x - me.x, z - me.z) < 1.5) continue;
        if (!this._setGoal(x, y, z, 'objective-patrol')) continue;
        this.objectivePatrolLast = { x, z };
        this.objectivePatrolHistory.push({ x, z });
        if (this.objectivePatrolHistory.length > 4) this.objectivePatrolHistory.shift();
        return true;
      }
      return false;
    }

    _doRoam(dt, me, out) {
      if (!this.goal || this.goal.kind !== 'roam' || this.t - this.goalSince > 35) {
        if (!this._pickRoamGoal(me)) { out.speed = 0; this.idleRoam = (this.idleRoam || 0) + dt; return; }
      }
      const st = this._follow(me, out);
      // иногда «идёт тихо» — когда догадка говорит, что игрок близко
      const b = this.belief;
      if (b.conf > 0.3 && Math.hypot(b.x - me.x, b.z - me.z) < 22) out.quiet = this.quietMode = (this.quietMode === undefined ? this.rng() < 0.35 : this.quietMode);
      else this.quietMode = undefined;
      if (st === 'arrived' || st === 'failed') {
        this.goal = null;
        if (st === 'arrived' && this.rng() < 0.18) { this.pause = 0.35 + this.rng() * 0.3; this.pauseYaw = me.yaw; }
      }
    }

    _pickRoamGoal(me) {
      const nav = this.nav, rng = this.rng, t = this.t, b = this.belief;
      const N = nav.mainNodes;
      if (!N.length) return false;
      let tries = 0, ok = false;
      const banned = new Set();
      while (tries++ < 3 && !ok) {
        let best = -1, bs = -Infinity;
        for (let k = 0; k < 30; k++) {
          const id = N[(rng() * N.length) | 0];
          if (banned.has(id)) continue;
          const x = nav.x[id], z = nav.z[id];
          const d = Math.hypot(x - me.x, z - me.z);
          if (d < 9) continue;
          const stale = Math.min(60, t - this._visitAt(x, z)) / 60;
          let hunt = 0;
          if (b.conf > 0.05) hunt = b.conf * Math.max(0, 1 - Math.hypot(x - b.x, z - b.z) / (b.radius + 35));
          const distScore = d < 14 ? -0.4 : Math.min(d, 60) / 60;
          const fw = ((x - me.x) / d) * this.heading.x + ((z - me.z) / d) * this.heading.z;
          let sc = 1.1 * stale + 1.6 * hunt + 0.6 * distScore + 0.35 * fw + (fw < -0.3 ? -0.6 : 0) + rng() * 0.25;
          for (const g of this.recentGoals) if (Math.hypot(g.x - x, g.z - z) < 12) { sc -= 0.7; break; }
          if (sc > bs) { bs = sc; best = id; }
        }
        if (best < 0) break;
        if (this._setGoal(nav.x[best], nav.y[best], nav.z[best], 'roam')) {
          ok = true;
          this.recentGoals.push({ x: nav.x[best], z: nav.z[best] });
          if (this.recentGoals.length > 5) this.recentGoals.shift();
          this.stats.goals++;
        } else banned.add(best);
      }
      return ok;
    }

    /* ---------- путь ---------- */
    _setGoal(x, y, z, kind) {
      const nav = this.nav, me = this.me;
      const gn = nav.nearestNode(x, y, z, 2.6, 5);
      if (gn < 0) return false;
      const sn = nav.nearestNode(me.x, me.y, me.z, 2.2, 4);
      if (sn < 0) return false;
      const p = nav.findPath(sn, gn, this.t, this.routeBias, this.o.routeBiasScale);
      this.stats.replans++;
      if (!p) { if (this.goal && this.goal.kind === kind) this.goal = null; return false; }
      this.goal = { x: nav.x[gn], y: nav.y[gn], z: nav.z[gn], node: gn, rawX: x, rawZ: z, kind };
      this.path = p; this.pathIdx = p.length > 1 && Math.hypot(nav.x[p[0]] - me.x, nav.z[p[0]] - me.z) < 0.9 ? 1 : 0;
      this.goalSince = this.t; this.lastRegoal = this.t;
      return true;
    }

    // Идём по пути; возвращает 'moving' | 'arrived' | 'failed'
    _follow(me, out) {
      const nav = this.nav, p = this.path;
      if (!p || !p.length) { return 'failed'; }
      const last = p.length - 1;
      // если срезали угол и ушли от узлов — берём ближайший узел впереди в окне из 8 (чтобы не возвращаться назад)
      {
        let bi = this.pathIdx, bd = Infinity;
        for (let k = this.pathIdx, ke = Math.min(last, this.pathIdx + 8); k <= ke; k++) {
          const d = Math.hypot(nav.x[p[k]] - me.x, nav.z[p[k]] - me.z);
          if (d < bd - 0.01) { bd = d; bi = k; }
        }
        if (bi > this.pathIdx && bd < 3) this.pathIdx = bi;
      }
      while (this.pathIdx < last) {
        const a = p[this.pathIdx], b = p[this.pathIdx + 1];
        const da = Math.hypot(nav.x[a] - me.x, nav.z[a] - me.z);
        // узел пройден: мы рядом с ним ИЛИ уже ближе к следующему, чем сам узел (проскочили сбоку)
        const passed = da < 0.85 || (da < 2.6 && Math.hypot(nav.x[b] - me.x, nav.z[b] - me.z) < Math.hypot(nav.x[b] - nav.x[a], nav.z[b] - nav.z[a]));
        if (!passed) break;
        this.pathIdx++;
      }
      const gl = this.goal;
      if (this.pathIdx >= last && Math.hypot(nav.x[p[last]] - me.x, nav.z[p[last]] - me.z) < 1.3) return 'arrived';
      let j = this.pathIdx;
      const maxJ = Math.min(last, this.pathIdx + 6);
      for (let k = maxJ; k > this.pathIdx; k--) {
        if (Math.hypot(nav.x[p[k]] - me.x, nav.z[p[k]] - me.z) > 8) continue;
        if (this.world.walkLine(me.x, me.y, me.z, nav.x[p[k]], nav.z[p[k]], false) !== null) { j = k; break; }
      }
      const tx = nav.x[p[j]], tz = nav.z[p[j]];
      const dx = tx - me.x, dz = tz - me.z, d = Math.hypot(dx, dz) || 1;
      out.dirX = dx / d; out.dirZ = dz / d; out.speed = 1; out.faceYaw = Math.atan2(dx, dz);
      return 'moving';
    }

    /* ---------- застревание ---------- */
    _stuck(dt, me, out) {
      if (this.lastPos && this.lastSpeedCmd > 0.5 && this.escapeT <= 0) {
        const moved = Math.hypot(me.x - this.lastPos.x, me.z - this.lastPos.z);
        const expected = (me.speed || 6) * this.lastSpeedCmd * dt;
        if (moved < expected * 0.18) this.stuckT += dt; else this.stuckT = Math.max(0, this.stuckT - dt * 2);
      } else if (this.lastSpeedCmd <= 0.5) this.stuckT = Math.max(0, this.stuckT - dt);
      this.lastPos = { x: me.x, z: me.z };
      if (this.stuckT > 0.7) {
        this.stuckT = 0; this.stuckCount++; this.stats.stuck++;
        const nav = this.nav;
        if (this.path && this.pathIdx < this.path.length) {
          nav.penalize(this.path[this.pathIdx], 8, this.t + 10);
          if (this.pathIdx + 1 < this.path.length) nav.penalize(this.path[this.pathIdx + 1], 4, this.t + 10);
        }
        // шаг в сторону от препятствия
        const ang = Math.atan2(out.dirX || this.heading.x, out.dirZ || this.heading.z) + (this.rng() < 0.5 ? 1 : -1) * (Math.PI / 2 + this.rng() * 0.6);
        this.escX = Math.sin(ang); this.escZ = Math.cos(ang); this.escapeT = 0.45;
        if (this.stuckCount >= 2) {
          // повторное застревание: возвращаем бота на ближайшую проходимую точку и выбираем новую цель
          this.stuckCount = 0; this.goal = null; this.path = null;
          if (this.mode === 'investigate' || this.mode === 'chase') this.mode = 'roam';
          const id = nav.nearestNode(me.x, me.y, me.z, 3, 4);
          if (id >= 0) { out.snap = { x: nav.x[id], y: nav.y[id], z: nav.z[id] }; this.stats.snaps = (this.stats.snaps || 0) + 1; }
        }
        else if (this.goal) this._setGoal(this.goal.rawX, this.goal.y, this.goal.rawZ, this.goal.kind);
      }
    }

    /* ---------- память посещённых мест ---------- */
    _visIdx(x, z) {
      const ix = clamp(Math.floor((x - this.world.bounds.minX) / this.visCell), 0, this.visW - 1);
      const iz = clamp(Math.floor((z - this.world.bounds.minZ) / this.visCell), 0, this.visH - 1);
      return iz * this.visW + ix;
    }
    _markVisit(x, z, t) {
      const b = this.world.bounds, c = this.visCell;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const ix = Math.floor((x - b.minX) / c) + dx, iz = Math.floor((z - b.minZ) / c) + dz;
        if (ix >= 0 && ix < this.visW && iz >= 0 && iz < this.visH) this.visit[iz * this.visW + ix] = t;
      }
    }
    _visitAt(x, z) { return this.visit[this._visIdx(x, z)]; }
  }

  return {
    version: '1.0',
    angDiff,
    World,
    Nav,
    Brain,
    buildWorld(data, params) { return new World(data, params); },
    buildNav(world, opts) { return new Nav(world, opts); },
    createBrain(world, nav, opts) { return new Brain(world, nav, opts); },
  };
});
