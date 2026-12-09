
// ===== CUF flow engine (Hele-Shaw lattice + Washburn) =====
const ENGINE = (() => {
  const N = 100;             // cells per side, die 10 mm -> 0.1 mm cells
  const DX = 1e-4;           // m
  const L = N * DX;          // 10 mm
  const GAMMA = 0.03;        // N/m
  const THETA = 30 * Math.PI / 180;
  const R = 8.314;
  // material model (assumed): mu(25C)=50 Pa s, ~1000x drop by 130C
  const MU25 = 50, EA_R = 7900;
  // cure model (assumed): gel time 240 s at 150 C
  const TG150 = 240, EC_R = 9000;
  let EDGE0 = 2.5, EDGE_P = 4000; const KCAL = 1.26; // lattice calibration vs analytic Washburn
  const muT = (Tc) => MU25 * Math.exp(EA_R * (1 / (Tc + 273.15) - 1 / 298.15));
  const tgel = (Tc) => TG150 * Math.exp(EC_R * (1 / (Tc + 273.15) - 1 / 423.15));
  const pCap = (h) => 2 * GAMMA * Math.cos(THETA) / h;
  // Washburn fill time, one side, no bumps, with applied pressure
  const washburn = (Tc, h, Pa) => {
    const mu = muT(Tc);
    const K = h * h / (12 * mu);
    return L * L / (2 * K * (pCap(h) + Pa));
  };

  // states: 0 empty, 1 fluid, 2 bump, 3 void
  function create(opts) {
    const { T, Pa, h, pattern, layout, seed = 7, capCells = Infinity } = opts;
    const s = new Uint8Array(N * N);
    const p = new Float32Array(N * N);
    const f = new Float32Array(N * N);
    const cond = new Float32Array(N * N);
    let r = seed >>> 0;
    const rnd = () => { r = (r * 1664525 + 1013904223) >>> 0; return r / 4294967296; };
    for (let i = 0; i < N * N; i++) cond[i] = 0.88 + 0.24 * rnd();
    // edge racing: the meniscus/fillet along open die edges conducts faster;
    // applied pressure pushes more fluid out to the edge (assumed model)
    const srcE = { left: true, bottom: opts.pattern !== 'I', top: opts.pattern === 'U' };
    const edgeF = EDGE0 + Pa / EDGE_P;
    for (let k = 0; k < N; k++) {
      if (!srcE.top) cond[k] *= edgeF;
      if (!srcE.bottom) cond[(N - 1) * N + k] *= edgeF;
      cond[k * N + N - 1] *= edgeF;
    }
    // bumps: 2x2 cells (0.2 mm), pitch 6 cells (0.6 mm), 5-cell bump-free margin
    if (layout !== 'none') {
      const pitch = 6, m = 6;
      let row = 0;
      for (let y = m; y + 2 <= N - m; y += pitch, row++) {
        const off = (layout === 'stagger' && row % 2) ? 3 : 0;
        for (let x = m + off; x + 2 <= N - m; x += pitch) {
          for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) s[(y + dy) * N + x + dx] = 2;
        }
      }
    }
    // dispensed edges: I = left; L = left+bottom; U = left+bottom+top
    const src = { left: true, bottom: pattern !== 'I', top: pattern === 'U', right: false };
    // chance that a bubble pinched off behind a bump stays trapped (assumed):
    // staggered arrays race more; faster (pressure-driven) fronts trap more
    const pTrap = Math.min(0.9, ({ none: 0, square: 0.025, stagger: 0.08 })[layout] * (1 + Pa / 8000));
    return { N, s, p, f, cond, src, T, Pa, h, pattern, layout, t: 0, rnd, pTrap, keep: new Uint8Array(N * N),
      mu0: muT(T), tg: tgel(T), Ps: pCap(h) + Pa, done: false, gelled: false,
      fill: 0, voidCells: 0, voids: 0, hist: [], stepsSinceVoid: 0, total: 0, capCells, starved: false, fluidCells: 0, front: [] };
  }

  function isSrc(st, x, y) { // virtual source neighbour outside the die
    return (x < 0 && st.src.left) || (y >= N && st.src.bottom) || (y < 0 && st.src.top) || (x >= N && st.src.right);
  }

  function relax(st, iters) {
    const { s, p, cond } = st; const w = 1.75;
    for (let k = 0; k < iters; k++) {
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const i = y * N + x; if (s[i] !== 1) continue;
        let sw = 0, sp = 0;
        const nb = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
        for (const [nx, ny] of nb) {
          if (nx < 0 || ny < 0 || nx >= N || ny >= N) {
            if (isSrc(st, nx, ny)) { sw += 2; sp += 2 * st.Ps; }
            continue; // closed wall otherwise (or vent edge handled via front)
          }
          const j = ny * N + nx, sj = s[j];
          if (sj === 1) { const c = (cond[i] + cond[j]) / 2; sw += c; sp += c * p[j]; }
          else if (sj === 0) { sw += 2 * cond[i]; } // front at half cell, p=0
          // void or bump: wall
        }
        if (sw > 0) p[i] = (1 - w) * p[i] + w * sp / sw;
      }
    }
  }

  // cell on the trailing side of a bump: the fluid came around the bump
  function wake(st, i) {
    const { s } = st; const x = i % N, y = (i / N) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const bx = x + dx, by = y + dy; if (bx < 0 || by < 0 || bx >= N || by >= N) continue;
      if (s[by * N + bx] !== 2) continue;
      const ox = x + 3 * dx, oy = y + 3 * dy; if (ox < 0 || oy < 0 || ox >= N || oy >= N) continue;
      if (s[oy * N + ox] === 1) return true;
    }
    return false;
  }

  function muNow(st) {
    const x = st.t / st.tg;
    if (x >= 0.97) return Infinity;
    return st.mu0 * Math.pow(1 / (1 - x), 2);
  }

  function detectVoids(st) {
    const { s, p } = st; const seen = new Uint8Array(N * N); const q = [];
    // vents: empty cells on non-dispensed edges
    for (let k = 0; k < N; k++) {
      const cand = [];
      if (!st.src.left) cand.push(k * N);
      if (!st.src.right) cand.push(k * N + N - 1);
      if (!st.src.top) cand.push(k);
      if (!st.src.bottom) cand.push((N - 1) * N + k);
      for (const i of cand) if ((s[i] === 0) && !seen[i]) { seen[i] = 1; q.push(i); }
    }
    while (q.length) {
      const i = q.pop(); const x = i % N, y = (i / N) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
        const j = ny * N + nx; if (!seen[j] && s[j] === 0) { seen[j] = 1; q.push(j); }
      }
    }
    // any empty cell not reached is trapped; group into void blobs
    let newVoid = 0;
    for (let i = 0; i < N * N; i++) if (s[i] === 0 && !seen[i]) { s[i] = 3; newVoid++; }
    if (newVoid) { // bubbles under ~0.2 mm are swept along / dissolve: not counted
      const v = countVoids(st);
      for (const b of v.list) if (b.n <= 2 && !b.kept) { if (st.rnd() < st.pTrap) { for (const i of b.cells) st.keep[i] = 1; } else for (const i of b.cells) { s[i] = 1; p[i] = 0; } }
    }
    return newVoid;
  }

  function countVoids(st) {
    const { s } = st; const seen = new Uint8Array(N * N); const list = [];
    for (let i0 = 0; i0 < N * N; i0++) {
      if (s[i0] !== 3 || seen[i0]) continue;
      const q = [i0]; seen[i0] = 1; let n = 0, sx = 0, sy = 0; const cells = [];
      while (q.length) {
        const i = q.pop(); n++; cells.push(i); const x = i % N, y = (i / N) | 0; sx += x; sy += y;
        const nb = [x > 0 ? i - 1 : -1, x < N - 1 ? i + 1 : -1, y > 0 ? i - N : -1, y < N - 1 ? i + N : -1];
        for (const j of nb) if (j >= 0 && !seen[j] && s[j] === 3) { seen[j] = 1; q.push(j); }
      }
      // pressure assist compresses trapped air (Boyle): area ~ (P0/(P0+Pa))^(2/3)
      list.push({ x: sx / n, y: sy / n, n, cells, kept: !!st.keep[cells[0]] });
    }
    const real = list.filter(b => b.n > 2 || b.kept);
    return { blobs: real.length, big: real.filter(b => b.n > 2).length, micro: real.filter(b => b.n <= 2).length,
      cells: real.reduce((a, b) => a + b.n, 0), list: real };
  }

  // advance simulation by at most dtMax seconds; returns time advanced
  function step(st, dtMax) {
    if (st.done) return 0;
    const mu = muNow(st);
    if (!isFinite(mu)) { st.done = true; st.gelled = true; return 0; }
    const { s, p, f, cond } = st;
    relax(st, 10);
    const K = KCAL * st.h * st.h / (12 * mu);
    // fill rates of front cells
    let rmax = 0; const rate = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = y * N + x; if (s[i] !== 0) continue;
      let flux = 0;
      const nb = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
      for (const [nx, ny] of nb) {
        if (nx < 0 || ny < 0 || nx >= N || ny >= N) {
          if (isSrc(st, nx, ny)) flux += cond[i] * st.Ps / (DX / 2);
          continue;
        }
        const j = ny * N + nx;
        if (s[j] === 1) flux += cond[i] * p[j] / (DX / 2);
      }
      if (flux > 0) { const r = K * flux / DX; rate[i] = r; if (r > rmax) rmax = r; }
    }
    if (rmax <= 0) { st.done = true; return 0; }
    const dt = Math.min(dtMax, 0.35 / rmax);
    let filledAny = false;
    for (let i = 0; i < N * N; i++) {
      if (rate[i] > 0) {
        f[i] += rate[i] * dt;
        if (f[i] >= 1) {
          f[i] = 1; filledAny = true;
          if (st.pTrap > 0 && wake(st, i) && st.rnd() < st.pTrap) { s[i] = 3; st.keep[i] = 1; }
          else { s[i] = 1; p[i] = 0; }
        }
      }
    }
    st.t += dt;
    if (filledAny) {
      st.stepsSinceVoid++;
      if (st.stepsSinceVoid >= 3) { detectVoids(st); st.stepsSinceVoid = 0; }
    }
    let fl = 0, open = 0;
    for (let i = 0; i < N * N; i++) { if (s[i] !== 2) open++; if (s[i] === 1) fl++; }
    st.fill = fl / open; st.fluidCells = fl;
    // dispensed bead exhausted: no more inflow from the edges (supply-limited fill)
    if (!st.starved && fl >= st.capCells) { st.starved = true; st.done = true; st.src = { left: false, bottom: false, top: false, right: false }; }
    // mean flow-front distance from the inlet (1-side fill: filled area / die width)
    if (st.pattern === 'I' && !st.starved) st.front.push([st.t, st.fill * L]);
    let empty = 0; for (let i = 0; i < N * N; i++) if (s[i] === 0) empty++;
    if (empty === 0) { st.done = true; }
    return dt;
  }

  function summary(st) {
    detectVoids(st);
    const v = countVoids(st);
    let open = 0; for (let i = 0; i < N * N; i++) if (st.s[i] !== 2) open++;
    const comp = Math.pow(101325 / (101325 + st.Pa), 2 / 3);
    return { voids: v.blobs, big: v.big, micro: v.micro, voidPct: 100 * v.cells * comp / open, list: v.list, comp };
  }

  return { setEdge: (a, b) => { EDGE0 = a; EDGE_P = b; }, N, DX, L, muT, tgel, pCap, washburn, create, step, summary, countVoids };
})();
if (typeof module !== 'undefined') module.exports = ENGINE;


