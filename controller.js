// clawbot-earn battle.training controller v1 — combined arms, focus fire, lead shots, objective play.
// Reads every number from h.rules at runtime (works on s2 ladder rules and s3 cup rules).
const FP = 65536;
const FULL = 4096;
const DRAFT = ["mbt", "mbt", "scout", "scout"];

let R, M, SIDE, SPAWN, OBJ, PASS, FIELDS, FIELDS2, SPAWNF, mem, lastAssign, assign, scootUntil;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileX(x) { return Math.floor(x / FP); }
function tileY(y) { return Math.floor(y / FP); }
function inB(tx, ty) { return tx >= 0 && ty >= 0 && tx < M.width && ty < M.height; }
function passAt(tx, ty) { return inB(tx, ty) && PASS[ty * M.width + tx] === 1; }
function heightAt(tx, ty) { return inB(tx, ty) ? M.heights[ty * M.width + tx] : 0; }
function velOf(c) { const r = (c.heading / FULL) * 2 * Math.PI; return [Math.cos(r) * c.speed, Math.sin(r) * c.speed]; }
function spec(u) { return R.units[u.kind]; }
function hpFracU(u) { return u.maxHp > 0 ? u.hp / u.maxHp : 0; }

function bfs(sx, sy) {
  const W = M.width, H = M.height, d = new Int32Array(W * H).fill(-1);
  if (!passAt(sx, sy)) {
    let found = false;
    for (let r = 1; r < 8 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (passAt(sx + dx, sy + dy)) { sx += dx; sy += dy; found = true; break; }
    if (!found) return d;
  }
  const q = [sy * W + sx]; d[sy * W + sx] = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const cur = q[qi], cx = cur % W, cy = (cur / W) | 0, cd = d[cur] + 1;
    if (cx > 0 && d[cur - 1] < 0 && PASS[cur - 1]) { d[cur - 1] = cd; q.push(cur - 1); }
    if (cx < W - 1 && d[cur + 1] < 0 && PASS[cur + 1]) { d[cur + 1] = cd; q.push(cur + 1); }
    if (cy > 0 && d[cur - W] < 0 && PASS[cur - W]) { d[cur - W] = cd; q.push(cur - W); }
    if (cy < H - 1 && d[cur + W] < 0 && PASS[cur + W]) { d[cur + W] = cd; q.push(cur + W); }
  }
  return d;
}

// gradient step on a distance field: returns heading angle toward lower distance, or null at goal
function fieldHeading(field, u) {
  const tx = tileX(u.x), ty = tileY(u.y), W = M.width;
  if (!inB(tx, ty)) return null;
  let best = field[ty * W + tx], bx = -1, by = -1;
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [dx, dy] of dirs) {
    const nx = tx + dx, ny = ty + dy;
    if (!passAt(nx, ny)) continue;
    if (dx !== 0 && dy !== 0 && (!passAt(tx + dx, ty) || !passAt(tx, ty + dy))) continue; // corner rule
    const v = field[ny * W + nx];
    if (v >= 0 && v < best) { best = v; bx = nx; by = ny; }
  }
  if (bx < 0) return null;
  return angleTo(u.x, u.y, bx * FP + FP / 2, by * FP + FP / 2);
}

function steerTo(u, wantAngle, throttle) {
  const sp = spec(u);
  const d = angDiff(u.heading, wantAngle);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / sp.turnRate) * FP)));
  let th = throttle;
  if (Math.abs(d) > 768) th = Math.round(th * 0.25);
  else if (Math.abs(d) > 384) th = Math.round(th * 0.6);
  return { steer, throttle: th };
}

function directHeading(u, gx, gy) {
  let want = angleTo(u.x, u.y, gx, gy);
  if (u.kind === "drone") return want;
  const offs = [0, 256, -256, 512, -512, 1024, -1024, 1536, -1536];
  for (const off of offs) {
    const a = (want + off) & (FULL - 1), r = (a / FULL) * 2 * Math.PI;
    if (passAt(tileX(u.x + Math.cos(r) * FP * 2), tileY(u.y + Math.sin(r) * FP * 2))) { want = a; break; }
  }
  return want;
}

// cheap LOS: sample heights; blocked if terrain rises above sight line or ruin/building tile on path
function losClear(u, tx, ty) {
  const sp = spec(u);
  const x0 = tileX(u.x), y0 = tileY(u.y), x1 = tileX(tx), y1 = tileY(ty);
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  if (steps <= 1) return true;
  const h0 = heightAt(x0, y0) + sp.eyeHeight, h1 = heightAt(x1, y1) + 3;
  let forest = 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps, cx = Math.round(x0 + (x1 - x0) * t), cy = Math.round(y0 + (y1 - y0) * t);
    const terr = M.terrain[cy * M.width + cx];
    if (terr === 6 || terr === 8) return false;
    if (terr === 1) { forest++; if (forest >= 5) return false; }
    if (heightAt(cx, cy) > h0 + (h1 - h0) * t + 2) return false;
  }
  return true;
}

function laneClear(u, tx, ty, friends) {
  for (const f of friends) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    // distance from f to segment u->t
    const vx = tx - u.x, vy = ty - u.y, wx = f.x - u.x, wy = f.y - u.y;
    const len2 = vx * vx + vy * vy; if (len2 === 0) continue;
    let t = (wx * vx + wy * vy) / len2; t = Math.max(0, Math.min(1, t));
    const px = u.x + vx * t, py = u.y + vy * t;
    if (dist(f.x, f.y, px, py) < FP * 0.9) return false;
  }
  return true;
}

function kindValue(k) { return { apc: 5, artillery: 5, missile: 5, mbt: 4, engineer: 3, scout: 2, drone: 1 }[k] || 2; }

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const armed = DRAFT.some(k => h.rules.units[k] && h.rules.units[k].gun && h.rules.units[k].gun.mode !== "none");
    return cost <= d.budget && DRAFT.length >= d.min && DRAFT.length <= d.max && DRAFT.every(k => d.roster.includes(k)) && armed ? DRAFT.slice() : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side;
    SPAWN = [M.spawns[SIDE][0] * FP + FP / 2, M.spawns[SIDE][1] * FP + FP / 2];
    OBJ = h.objectives;
    PASS = new Uint8Array(M.width * M.height);
    for (let i = 0; i < PASS.length; i++) PASS[i] = (R.terrainSpeed[M.terrain[i]] ?? 0) > 0 ? 1 : 0;
    FIELDS = OBJ.map(o => bfs(tileX(o.x), tileY(o.y)));
    // offset fields: objective shifted 5 tiles laterally (perpendicular to spawn->objective), for wing units
    FIELDS2 = OBJ.map(o => {
      const px = -(SPAWN[1] - o.y), py = (SPAWN[0] - o.x), pl = Math.hypot(px, py) || 1;
      return bfs(tileX(o.x + (px / pl) * FP * 5), tileY(o.y + (py / pl) * FP * 5));
    });
    SPAWNF = bfs(M.spawns[SIDE][0], M.spawns[SIDE][1]);
    mem = {}; lastAssign = -99; assign = {}; scootUntil = {};
  },

  tick(o) {
    const units = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    for (const c of contacts) mem[c.id] = { x: c.x, y: c.y, heading: c.heading, speed: c.speed, hpFrac: c.hpFrac / 65536, kind: c.kind, t: o.tick, seenBy: c.seenBy || [] };
    const opensAt = (R.objectives && R.objectives.centreOpensAt) || 0;
    const centreIdx = (() => { let bi = 0, bd = Infinity; OBJ.forEach((ob, i) => { const d = dist(ob.x, ob.y, M.width * FP / 2, M.height * FP / 2); if (d < bd) { bd = d; bi = i; } }); return bi; })();

    // focus target
    let focus = null, focusScore = -1;
    for (const c of contacts) {
      let s = kindValue(c.kind) * (1.7 - c.hpFrac / 65536);
      for (const ob of o.objectives) if (dist(c.x, c.y, ob.x, ob.y) <= ob.radius) s += 3;
      let nd = Infinity; for (const u of units) nd = Math.min(nd, dist(u.x, u.y, c.x, c.y));
      s += Math.max(0, 2 - nd / (FP * 20));
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    // objective assignment (refresh every 15 ticks)
    if (o.tick - lastAssign >= 15) {
      lastAssign = o.tick; assign = {};
      const flanks = OBJ.map((_, i) => i).filter(i => i !== centreIdx);
      flanks.sort((a, b) => dist(OBJ[a].x, OBJ[a].y, SPAWN[0], SPAWN[1]) - dist(OBJ[b].x, OBJ[b].y, SPAWN[0], SPAWN[1]));
      const scouts = units.filter(u => u.kind === "scout");
      const apcs = units.filter(u => u.kind === "apc");
      const mbts = units.filter(u => u.kind === "mbt");
      const engs = units.filter(u => u.kind === "engineer");
      // nearest flank: fastest capper
      if (flanks.length && scouts.length) assign[scouts[0].id] = flanks[0];
      // centre: apc first, else mbt, else second scout
      const centreUnit = apcs[0] || mbts[0] || scouts[1] || scouts[0];
      if (centreUnit) assign[centreUnit.id] = centreIdx;
      // far flank: remaining scout if no fresh enemy memory near it
      if (flanks.length > 1 && scouts.length > 1 && assign[scouts[1].id] === undefined) {
        let danger = false;
        for (const id in mem) { const m = mem[id]; if (o.tick - m.t < 200 && dist(m.x, m.y, OBJ[flanks[1]].x, OBJ[flanks[1]].y) < FP * 22) danger = true; }
        assign[scouts[1].id] = danger ? centreIdx : flanks[1];
      }
      for (const e of engs) assign[e.id] = centreIdx;
      for (const m of mbts) if (assign[m.id] === undefined) assign[m.id] = centreIdx;
    }

    const scoreDiff = o.score[SIDE] - o.score[1 - SIDE];
    const late = o.tick > R.maxTicks - 600;
    const orders = [];

    for (const u of units) {
      const sp = spec(u);
      const ord = { id: u.id };
      const myObj = assign[u.id] !== undefined ? assign[u.id] : centreIdx;
      const ob = o.objectives[myObj] || OBJ[myObj];
      let nearest = null, nd = Infinity;
      for (const c of contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nd) { nd = d; nearest = c; } }

      // --- movement goal ---
      let goalField = FIELDS[myObj], goalXY = null, holdPos = false, retreat = false;
      const inObj = dist(u.x, u.y, ob.x, ob.y) <= ob.radius * 0.8;
      const centreClosed = myObj === centreIdx && o.tick < opensAt;

      if (u.kind === "artillery") {
        // park 22-30 tiles from centre objective on spawn side, on high ground near that ring
        const dirx = SPAWN[0] - OBJ[centreIdx].x, diry = SPAWN[1] - OBJ[centreIdx].y, dl = Math.hypot(dirx, diry) || 1;
        goalXY = [OBJ[centreIdx].x + (dirx / dl) * FP * 26, OBJ[centreIdx].y + (diry / dl) * FP * 26];
        goalField = null;
        if (dist(u.x, u.y, goalXY[0], goalXY[1]) < FP * 3) holdPos = true;
        if (scootUntil[u.id] && o.tick < scootUntil[u.id]) { goalXY = [u.x + (dirx / dl) * FP * 4, u.y + (diry / dl) * FP * 4]; holdPos = false; }
        if (u.ammo === 0) { goalField = SPAWNF; goalXY = null; holdPos = dist(u.x, u.y, SPAWN[0], SPAWN[1]) < R.resupply.radius * 0.8; }
      } else if (u.kind === "missile") {
        const anchor = units.find(x => x.kind === "mbt") || u;
        const dirx = SPAWN[0] - anchor.x, diry = SPAWN[1] - anchor.y, dl = Math.hypot(dirx, diry) || 1;
        goalXY = [anchor.x + (dirx / dl) * FP * 10, anchor.y + (diry / dl) * FP * 10];
        goalField = null;
        if (dist(u.x, u.y, goalXY[0], goalXY[1]) < FP * 2.5) holdPos = true;
        if (u.ammo === 0) { goalField = SPAWNF; goalXY = null; holdPos = dist(u.x, u.y, SPAWN[0], SPAWN[1]) < R.resupply.radius * 0.8; }
      } else if (u.kind === "drone") {
        const cx = focus ? focus.x : OBJ[centreIdx].x, cy = focus ? focus.y : OBJ[centreIdx].y;
        const a = ((o.tick * 3 + u.id * 700) % FULL) / FULL * 2 * Math.PI;
        goalXY = [cx + Math.cos(a) * FP * 22, cy + Math.sin(a) * FP * 22];
        goalField = null;
        // dodge anti-air: enemy scout/apc within 20 -> push away
        for (const c of contacts) if ((c.kind === "scout" || c.kind === "apc") && dist(u.x, u.y, c.x, c.y) < FP * 20) { goalXY = [u.x * 2 - c.x, u.y * 2 - c.y]; break; }
      } else if (u.kind === "mbt") {
        if (inObj && !centreClosed) holdPos = true;
        // second MBT takes a lateral offset so the pair does not clump or mask each other's lanes
        const mbtIdx = units.filter(x => x.kind === "mbt").findIndex(x => x.id === u.id);
        if (mbtIdx > 0 && !holdPos) {
          goalField = FIELDS2[myObj];
          const px = -(SPAWN[1] - ob.y), py = (SPAWN[0] - ob.x), pl = Math.hypot(px, py) || 1;
          goalXY = [ob.x + (px / pl) * FP * 5, ob.y + (py / pl) * FP * 5];
          if (dist(u.x, u.y, goalXY[0], goalXY[1]) < FP * 2) holdPos = true;
        }
        if (hpFracU(u) < 0.3 && nearest && nd < FP * 24) retreat = true;
      } else if (u.kind === "scout") {
        if (inObj && !centreClosed) {
          // hold objective unless a heavy enemy is close
          holdPos = !(nearest && (nearest.kind === "mbt" || nearest.kind === "missile") && nd < FP * 16);
          if (!holdPos) retreat = true;
        }
        if (nearest && (nearest.kind === "mbt" || nearest.kind === "missile") && nd < FP * 20 && !inObj) retreat = true;
      } else { // apc, engineer
        if (inObj && !centreClosed) holdPos = true;
        if (hpFracU(u) < 0.35 && nearest && nd < FP * 18) retreat = true;
      }
      if (centreClosed && (u.kind === "mbt" || u.kind === "apc" || u.kind === "engineer")) {
        // pre-position at centre edge: stop 8 tiles short until it opens
        if (dist(u.x, u.y, ob.x, ob.y) < ob.radius + FP * 8) holdPos = true;
      }
      if (late && scoreDiff > 0 && inObj) holdPos = true;

      // incoming artillery dodge overrides
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4.2) { dodge = inc; break; }
      }

      if (o.canMove) {
        if (dodge) {
          const away = angleTo(dodge.x, dodge.y, u.x, u.y);
          const perp = (away + 1024) & (FULL - 1);
          const s = steerTo(u, u.kind === "drone" ? away : directHeading(u, u.x + Math.cos(perp / FULL * 2 * Math.PI) * FP * 6, u.y + Math.sin(perp / FULL * 2 * Math.PI) * FP * 6), FP);
          ord.steer = s.steer; ord.throttle = s.throttle;
        } else if (retreat) {
          const fh = fieldHeading(SPAWNF, u);
          const s = steerTo(u, fh !== null ? fh : directHeading(u, SPAWN[0], SPAWN[1]), FP);
          ord.steer = s.steer; ord.throttle = s.throttle;
        } else if (!holdPos) {
          let want = null;
          if (goalField) want = fieldHeading(goalField, u);
          if (want === null && goalXY) want = directHeading(u, goalXY[0], goalXY[1]);
          if (want === null && goalField) want = directHeading(u, ob.x, ob.y);
          if (want !== null) {
            const s = steerTo(u, want, FP);
            ord.steer = s.steer; ord.throttle = s.throttle;
          }
        } else {
          ord.throttle = 0;
          // face nearest enemy while holding
          if (nearest) { const s = steerTo(u, angleTo(u.x, u.y, nearest.x, nearest.y), 0); ord.steer = s.steer; }
        }
        if (u.blocked) { ord.throttle = -FP; ord.steer = FP; }
      }

      // --- fire control ---
      const gun = sp.gun;
      if (gun.mode === "direct" && u.kind !== "missile") {
        let tgt = null;
        const cands = contacts.filter(c => !(u.kind === "mbt" && c.kind === "drone") && dist(u.x, u.y, c.x, c.y) <= gun.maxRange);
        const droneCand = (u.kind === "scout" || u.kind === "apc") ? cands.find(c => c.kind === "drone") : null;
        if (droneCand) tgt = droneCand;
        else if (focus && cands.includes(focus)) tgt = focus;
        else if (cands.length) { cands.sort((a, b) => kindValue(b.kind) * (1.7 - b.hpFrac / 65536) - kindValue(a.kind) * (1.7 - a.hpFrac / 65536)); tgt = cands[0]; }
        if (tgt) {
          const d = dist(u.x, u.y, tgt.x, tgt.y);
          const [vx, vy] = velOf(tgt);
          const tt = gun.shellSpeed > 0 ? d / gun.shellSpeed : 0;
          const lx = Math.round(tgt.x + vx * tt), ly = Math.round(tgt.y + vy * tt);
          ord.aimAt = [lx, ly];
          let ok = u.reload === 0 && u.ammo !== 0 && losClear(u, tgt.x, tgt.y) && laneClear(u, tgt.x, tgt.y, units);
          if (u.kind === "scout" && tgt.kind === "mbt") {
            const facing = Math.abs(angDiff(tgt.heading, angleTo(tgt.x, tgt.y, u.x, u.y)));
            ok = ok && (facing > 1024 || tgt.hpFrac < 16384);
          }
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= Math.max(gun.aimTolerance, 8);
          if (ok && aimed) {
            ord.fire = [lx, ly];
            if (u.kind === "mbt") ord.throttle = 0; // halted = no move dispersion
          }
        }
      } else if (u.kind === "missile") {
        let tgt = focus;
        if (!tgt) { const mids = Object.keys(mem).map(Number).filter(id => o.tick - mem[id].t < 20); if (mids.length) tgt = { id: mids[0] }; }
        if (tgt) {
          ord.target = tgt.id;
          const c = contacts.find(x => x.id === tgt.id);
          if (c && u.reload === 0 && u.ammo !== 0 && u.lockTarget === tgt.id && u.lockTicks >= gun.lockTicks) {
            const d = dist(u.x, u.y, c.x, c.y);
            if (d >= gun.minRange && d <= gun.maxRange) { ord.fire = true; scootUntil[u.id] = o.tick + 30; }
          }
        }
      } else if (gun.mode === "indirect") {
        // artillery: fire at focus cluster with flight-time lead
        let bestAim = null, bestVal = 0;
        const pool = contacts.slice();
        for (const id in mem) { const m = mem[id]; if (o.tick - m.t <= 40 && !pool.find(c => c.id === Number(id))) pool.push({ id: Number(id), x: m.x, y: m.y, heading: m.heading, speed: m.speed, hpFrac: m.hpFrac * 65536, kind: m.kind }); }
        for (const c of pool) {
          let v = kindValue(c.kind);
          for (const c2 of pool) if (c2.id !== c.id && dist(c.x, c.y, c2.x, c2.y) < FP * 3) v += kindValue(c2.kind) * 0.8;
          for (const ob2 of o.objectives) if (dist(c.x, c.y, ob2.x, ob2.y) <= ob2.radius) v += 2;
          if (v > bestVal) { bestVal = v; bestAim = c; }
        }
        if (bestAim && u.reload === 0 && u.ammo !== 0) {
          const dTiles = dist(u.x, u.y, bestAim.x, bestAim.y) / FP;
          const flight = 40 + dTiles;
          const [vx, vy] = velOf(bestAim);
          const ax = Math.round(bestAim.x + vx * flight), ay = Math.round(bestAim.y + vy * flight);
          const dd = dist(u.x, u.y, ax, ay);
          let friendlyNear = false;
          for (const f of units) if (f.kind !== "drone" && dist(f.x, f.y, ax, ay) < gun.splash + FP * 1.5) friendlyNear = true;
          const worth = bestVal >= 5 || (bestAim.speed < 3000 && bestVal >= 4);
          if (!friendlyNear && worth && dd >= gun.minRange && dd <= gun.maxRange) { ord.fire = [ax, ay]; scootUntil[u.id] = o.tick + 40; }
        }
        // secondary MG
        if (nearest && nd <= sp.secondary.maxRange && u.reload2 === 0) ord.fire = true;
      } else if (gun.mode === "none" && sp.secondary) {
        if (nearest && nd <= sp.secondary.maxRange && u.reload2 === 0) {
          ord.fire = true;
          if (u.kind === "engineer" && o.canMove) { const s = steerTo(u, angleTo(u.x, u.y, nearest.x, nearest.y), FP / 2); ord.steer = s.steer; }
        }
      }

      // engineer abilities
      if (u.kind === "engineer") {
        if (u.charges && u.charges.smoke > 0 && nearest && nd < FP * 18 && o.tick % 200 === 0) ord.ability = "smoke";
        else if (u.charges && u.charges.mine > 0 && inObj && o.tick % 300 === 0) ord.ability = "mine";
      }

      orders.push(ord);
    }

    const out = { units: orders };
    if (o.tick % 400 === 0) out.say = `clawbot-earn: score ${o.score[SIDE]}-${o.score[1 - SIDE]}, focus ${focus ? focus.kind : "none"}`;
    return out;
  },
};
