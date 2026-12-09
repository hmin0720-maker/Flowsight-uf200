(() => {
  const E = ENGINE, TH = THERMAL, N = E.N;
  const $ = (id) => document.getElementById(id);
  const css = () => { const s = getComputedStyle(document.documentElement); const g = (n) => s.getPropertyValue(n).trim(); return {
    bg: g('--bg'), panel: g('--panel'), panel2: g('--panel-2'), ink: g('--ink'), muted: g('--muted'), line: g('--line'),
    amber: g('--amber'), amberFill: g('--amber-fill'), teal: g('--teal'), danger: g('--danger'), ok: g('--ok'), warnc: g('--warnc'), glass: g('--glass'),
    glassEdge: g('--glass-edge'), metal: g('--metal'), metalDark: g('--metal-dark'), screen: g('--screen'), screenInk: g('--screen-ink'),
    fui: g('--font-ui'), fdata: g('--font-data') }; };
  let C = css();
  const refreshTheme = () => { C = css(); hexCache = {}; drawAll(true); };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', refreshTheme);
  new MutationObserver(refreshTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // =====================================================================
  // constants
  // =====================================================================
  const TS = 25;                       // thermal / machine-time acceleration outside the flow phase
  const STABLE_HOLD = 60;              // s   ±1 °C hold before dispensing (report §4.5)
  const NEEDLE_MIN = 60;               // °C  pump interlock (report §5.2)
  const NEEDLE_WAIT_MAX = 90;          // s   machine time
  const PUMP_LIMIT = 0.5e6;            // Pa  syringe pressure at which StallGuard trips
  const SYRINGE_FULL = 1000;           // μL
  const PURGE = 0.5;                   // μL per run
  const NL_STEP = 5.6;                 // nL per pump step (report §5)
  const GAP_SHARE = 0.85;              // fraction of the dispensed bead that enters the gap
  const CELL_AREA = E.DX * E.DX;       // m²
  const OPEN_CELLS = { none: N * N, square: N * N - 4 * Math.pow(Math.floor((N - 12 - 2) / 6) + 1, 2), stagger: 0 };
  OPEN_CELLS.stagger = (() => { let c = 0; const pitch = 6, m = 6; let row = 0; for (let y = m; y + 2 <= N - m; y += pitch, row++) { const off = row % 2 ? 3 : 0; for (let x = m + off; x + 2 <= N - m; x += pitch) c += 4; } return N * N - c; })();
  OPEN_CELLS.square = (() => { let c = 0; for (let y = 6; y + 2 <= N - 6; y += 6) for (let x = 6; x + 2 <= N - 6; x += 6) c += 4; return N * N - c; })();
  const PAT_FACTOR = { I: 1, L: 0.36, U: 0.18 };   // fill-time ratio vs 1-side (from v1 simulator runs)
  const BUMP_FACTOR = { none: 1, square: 1.09, stagger: 1.12 };

  const ALARMS = {
    SENSOR_FAULT: { title: '온도 센서 이상 (Pt100 단선)', layer: '소프트웨어', cause: 'MAX31865가 RTD 개방(fault 비트)을 보고했습니다. 온도를 알 수 없으므로 히터 출력을 즉시 0으로 만들었습니다.', action: '센서 커넥터·배선을 점검하고 고장을 해제한 뒤 RESET' },
    OVERTEMP_SW: { title: '과열 1단계 · 소프트웨어 상한 160 °C', layer: '1단계 (MCU)', cause: '측정 온도가 160 °C를 넘었습니다. MCU가 PA5로 안전 릴레이 K1을 열어 모든 가열 전원(24V_SW)을 끊었습니다.', action: '150 °C 미만으로 냉각된 뒤 RESET (자가진단 수행)' },
    OVERTEMP_HW: { title: '과열 2단계 · 하드웨어 비교기 170 °C', layer: '2단계 (LM393)', cause: 'MCU와 독립된 NTC2 비교기가 170 °C를 감지해 K1 코일 전원을 끊었습니다. 소프트웨어 보호가 동작하지 않은 상태입니다.', action: 'MCU 상태를 확인하고, 150 °C 미만으로 냉각된 뒤 RESET' },
    FUSE_BLOWN: { title: '과열 3단계 · 온도 퓨즈 184 °C 용단', layer: '3단계 (온도 퓨즈)', cause: '소프트웨어와 비교기가 모두 동작하지 않아 온도 퓨즈가 끊어졌습니다. 가열 회로가 영구 차단되었습니다.', action: '원인 부품을 교체하고 온도 퓨즈를 교체한 뒤 RESET' },
    MCU_TIMEOUT: { title: 'MCU 응답 없음 (하트비트 끊김)', layer: 'PC 감시', cause: 'PC가 2초 동안 MCU 상태 패킷을 받지 못했습니다. K1은 MCU가 구동하므로 PC에서 가열을 끊을 수 없고, 하드웨어 보호(비교기·퓨즈)에 의존합니다.', action: '비상정지를 누르거나 전원을 차단하고 MCU를 재시작한 뒤 RESET' },
    DOOR_OPEN: { title: '도어 열림 인터록', layer: '하드웨어 인터록', cause: '도어 스위치(NC 직렬)가 열려 K1이 떨어졌습니다. 가열과 축 구동이 모두 멈췄습니다.', action: '도어를 닫고 RESET' },
    ESTOP: { title: '비상정지', layer: '하드웨어 인터록', cause: '비상정지 버튼이 눌려 K1과 모터 드라이버 전원이 차단되었습니다.', action: '비상정지 버튼을 해제하고 RESET' },
    NEEDLE_COLD: { title: '니들 온도 미달 · 펌프 잠금', layer: '소프트웨어 인터록', cause: '니들이 60 °C에 도달하지 못했습니다. 이 상태에서 토출하면 점도가 높아 시린지 압력이 최대 4 MPa까지 올라갑니다(보고서 5.2절).', action: '니들 히터를 점검하고 RESET' },
    PUMP_STALL: { title: '펌프 과부하 (노즐 막힘)', layer: '드라이버 (StallGuard)', cause: 'TMC2209 StallGuard가 플런저 부하 급증을 감지했습니다. 추정 시린지 압력이 0.5 MPa를 넘어 토출을 중단했습니다.', action: '니들을 교체하거나 퍼지하고 RESET' },
  };

  // =====================================================================
  // recipe / parameters
  // =====================================================================
  const P = { T: 90, Pa: 0, h: 50, pattern: 'I', layout: 'square', vol: 6, ntemp: 80 };
  const gapVol = (h, lay) => OPEN_CELLS[lay] * CELL_AREA * h * 1e-6 * 1e9;            // μL (h in μm)
  const recVol = (h, lay) => Math.round(gapVol(h, lay) * 1.4 * 10) / 10;               // +40 % fillet (report §5)
  const fmtT = (s) => !isFinite(s) ? '–' : s < 60 ? s.toFixed(1) + ' s' : s < 3600 ? (s / 60).toFixed(1) + ' 분' : (s / 3600).toFixed(1) + ' 시간';
  const fmtMu = (m) => m >= 1 ? m.toFixed(2) + ' Pa·s' : (m * 1000).toFixed(0) + ' mPa·s';
  const predFill = (p) => E.washburn(p.T, p.h * 1e-6, p.Pa * 1000) * PAT_FACTOR[p.pattern] * BUMP_FACTOR[p.layout];

  // =====================================================================
  // machine state
  // =====================================================================
  const th = TH.create(25, P.ntemp);
  const F = { door: false, estop: false, clog: false };       // non-thermal faults
  let S = 'IDLE', phaseT = 0, mt = 0, thAcc = 0;               // state, real time in phase, machine time
  let st = null, hist = [], result = null, speed = 1, seed = 11, stableT = 0, waitT = 0;
  let pumpP = 0, dispensedNow = 0, syringe = SYRINGE_FULL, heartbeatLost = 0;
  let alarms = [];                                             // active alarm codes (latched), most severe last
  let tHist = [], runStartMt = null, lastTPush = -1;
  const PH = { home: 1.0, move: 1.2, dispense: 2.0, retract: 1.0 };
  const SEV = ['MCU_TIMEOUT', 'NEEDLE_COLD', 'PUMP_STALL', 'SENSOR_FAULT', 'DOOR_OPEN', 'ESTOP', 'OVERTEMP_SW', 'OVERTEMP_HW', 'FUSE_BLOWN'];

  const STATE_TXT = { IDLE: '대기', PREHEAT: 'PID 예열', STABLE: '온도 안정화', HOME: '원점 복귀', MOVE: '니들 이동', NEEDLE_WAIT: '니들 승온 대기', DISPENSE: '정량 도포', FLOW: '모세관 충전 · 녹화', RETRACT: '니들 복귀', DONE: '완료 · 온도 유지', ABORT: '중지 · 복귀', ALARM: '알람 정지' };
  const ACTIVE = ['PREHEAT', 'STABLE', 'HOME', 'MOVE', 'NEEDLE_WAIT', 'DISPENSE', 'FLOW', 'RETRACT'];
  const isActive = () => ACTIVE.includes(S);

  // ---------- event log ----------
  const evlog = $('evlog');
  function ev(level, text) {
    const d = document.createElement('div');
    const m = Math.floor(mt / 60), s = (mt % 60).toFixed(1).padStart(4, '0');
    d.innerHTML = `<span class="t">${String(m).padStart(2, '0')}:${s}</span><span class="lv-${level}"></span>`;
    d.lastChild.textContent = text;
    evlog.appendChild(d); while (evlog.children.length > 300) evlog.firstChild.remove();
    evlog.scrollTop = evlog.scrollHeight;
  }

  function setState(next, note) {
    if (S === next) return;
    S = next; phaseT = 0;
    const order = ['preheat', 'stable', 'move', 'dispense', 'flow', 'end'];
    const map = { PREHEAT: 'preheat', STABLE: 'stable', HOME: 'move', MOVE: 'move', NEEDLE_WAIT: 'move', DISPENSE: 'dispense', FLOW: 'flow', RETRACT: 'end', DONE: 'end' };
    const idx = order.indexOf(map[S]);
    for (const el of document.querySelectorAll('.phase')) {
      const i = order.indexOf(el.dataset.p);
      el.classList.toggle('on', i === idx); el.classList.toggle('done', idx > i && idx >= 0);
    }
    if (note !== false) ev('info', `상태 → ${S} (${STATE_TXT[S]})${note ? ' · ' + note : ''}`);
    updateButtons(); updateStateBadge();
  }
  function updateStateBadge() {
    const el = $('state');
    el.className = 'state ' + (S === 'ALARM' ? 'alarm' : isActive() ? 'run' : S === 'DONE' ? 'hold' : '');
    $('stateTxt').textContent = `${S} · ${STATE_TXT[S]}`;
    $('machineTag').textContent = STATE_TXT[S];
  }

  // ---------- alarms ----------
  function raise(code, extra) {
    if (alarms.includes(code)) return;
    alarms.push(code); alarms.sort((a, b) => SEV.indexOf(a) - SEV.indexOf(b));
    ev('alarm', `ALARM ${code} · ${ALARMS[code].title}${extra ? ' · ' + extra : ''}`);
    const wasRunning = isActive();
    if (code !== 'MCU_TIMEOUT') {
      // firmware reaction (only if MCU alive): heater off, stop motion
      if (!th.faults.mcuHang) { th.enabled = false; th.needleOn = false; }
      if (wasRunning && st && !result) logAborted(code);
      if (S !== 'ALARM') setState('ALARM', false);
    } else if (S !== 'ALARM') { setState('ALARM', false); }
    showAlarm();
  }
  function showAlarm() {
    const box = $('alarm');
    if (!alarms.length) { box.hidden = true; return; }
    const code = alarms[alarms.length - 1], a = ALARMS[code];
    box.hidden = false;
    $('alCode').textContent = `${code} · ${a.layer}` + (alarms.length > 1 ? `  (+${alarms.length - 1}건: ${alarms.slice(0, -1).join(', ')})` : '');
    $('alTitle').textContent = a.title;
    $('alDet').innerHTML = '';
    const c = document.createElement('div'); c.textContent = a.cause;
    const ac = document.createElement('div'); ac.innerHTML = '<b>조치</b> '; ac.appendChild(document.createTextNode(a.action));
    $('alDet').append(c, ac);
    $('alMsg').textContent = resetBlock() || '';
  }
  // returns a reason string if RESET is not yet allowed
  function resetBlock() {
    if (F.estop) return '비상정지 버튼이 눌려 있습니다.';
    if (F.door) return '도어가 열려 있습니다.';
    if (th.faults.sensorOpen) return 'Pt100 단선 상태입니다.';
    if (th.faults.mcuHang) return 'MCU가 응답하지 않습니다 (고장 해제 = 재시작).';
    if (!th.fuse) return '온도 퓨즈가 끊어졌습니다. 퓨즈를 교체하세요.';
    if (th.T >= 150) return `냉각 중 (${th.T.toFixed(0)} °C → 150 °C 미만)`;
    if (th.faults.needleFail && alarms.includes('NEEDLE_COLD')) return '니들 히터 고장 상태입니다.';
    if (F.clog && alarms.includes('PUMP_STALL')) return '노즐이 막혀 있습니다.';
    return '';
  }
  $('reset').addEventListener('click', () => {
    const why = resetBlock();
    if (why) { ev('warn', 'RESET 거부 · ' + why); $('alMsg').textContent = why; return; }
    // self-test: with PWM = 0 and K1 closed, heater current must be zero
    if (th.faults.mosfetShort) { ev('alarm', '자가진단 실패 · PWM 0 %에서 히터 전류 감지 → Q1(IRLB8721) 단락 의심. K1 개방 유지'); $('alMsg').textContent = '자가진단 실패: 히터 MOSFET 단락. 부품 교체(고장 해제) 후 RESET'; return; }
    alarms = []; th.k1 = true; th.enabled = false; th.needleOn = false; heartbeatLost = 0;
    ev('ok', 'RESET · 자가진단 통과 (히터 누설 전류 0, 센서 정상, 인터록 닫힘) · K1 재투입');
    showAlarm(); setState('IDLE');
  });

  // =====================================================================
  // preflight checks
  // =====================================================================
  function preflight() {
    const out = [];
    const add = (lv, txt) => out.push([lv, txt]);
    add(F.door ? 'fail' : 'ok', F.door ? '도어 열림 — 닫아야 실행 가능' : '도어 닫힘');
    add(F.estop ? 'fail' : 'ok', F.estop ? '비상정지 눌림' : '비상정지 해제');
    add(th.faults.sensorOpen ? 'fail' : 'ok', th.faults.sensorOpen ? '온도 센서 이상 (Pt100 단선)' : '온도 센서 정상');
    add(!th.fuse ? 'fail' : 'ok', !th.fuse ? '온도 퓨즈 용단 — 교체 필요' : '가열 회로 정상 (K1 · 퓨즈)');
    const need = P.vol + PURGE;
    add(syringe < need ? 'fail' : syringe < 50 ? 'warn' : 'ok', syringe < need ? `시린지 잔량 부족 (${syringe.toFixed(1)} / 필요 ${need.toFixed(1)} μL)` : `시린지 잔량 ${syringe.toFixed(0)} μL`);
    const gv = gapVol(P.h, P.layout), needIn = gv / GAP_SHARE, rv = recVol(P.h, P.layout);
    if (P.vol < needIn) add('warn', `토출량 부족 — 미충전 예상 (완전 충전에 ${needIn.toFixed(1)} μL 이상 필요)`);
    else if ((P.vol - gv) / gv > 0.9) add('warn', `토출량 과다 — 필렛 과다·블리드 예상 (권장 ${rv} μL)`);
    else add('ok', `토출량 적정 (갭 체적 ${gv.toFixed(2)} μL, 권장 ${rv} μL)`);
    const tf = predFill(P), tg = E.tgel(P.T), r = tg / tf;
    add(r < 1.5 ? 'fail' : r < 4 ? 'warn' : 'ok', r < 1.5 ? `겔화 전 충전 불가 (겔화 ${fmtT(tg)} < 충전 ${fmtT(tf)} × 1.5)` : r < 4 ? `겔화 여유 작음 (겔화/충전 = ${r.toFixed(1)}배)` : `겔화 여유 충분 (${r.toFixed(0)}배)`);
    if (P.T > 120) add('warn', '120 °C 이상 — 가사시간 급감 구간');
    if (P.Pa >= 8) add('warn', '가압 8 kPa 이상 — 가장자리 번짐·레이싱 증가');
    if (tf > 600) add('warn', `충전 예측 ${fmtT(tf)} — 수업 시간 초과 (온도↑ 또는 갭↑)`);
    return out;
  }
  let pfCache = '';
  function renderPreflight() {
    const pf = preflight();
    const html = pf.map(([lv, t]) => `<li class="${lv}"><span class="ic">${lv === 'ok' ? '✓' : lv === 'warn' ? '!' : '✕'}</span><span>${t}</span></li>`).join('');
    if (html !== pfCache) { $('preflight').innerHTML = html; pfCache = html; }
    return pf;
  }

  // =====================================================================
  // UI inputs
  // =====================================================================
  function updatePredict() {
    const h = P.h * 1e-6, mu = E.muT(P.T), pc = E.pCap(h), tg = E.tgel(P.T);
    $('tempV').textContent = P.T + ' °C';
    $('pressV').textContent = P.Pa.toFixed(1) + ' kPa';
    $('volV').textContent = P.vol.toFixed(1) + ' μL';
    $('ntempV').textContent = P.ntemp + ' °C';
    $('pMu').textContent = fmtMu(mu);
    $('pPc').textContent = (pc / 1000).toFixed(2) + ' kPa';
    $('pFill').textContent = fmtT(predFill(P));
    $('pGel').textContent = fmtT(tg);
    $('pressHint').textContent = P.Pa > 0 ? `구동 압력 ${((pc + P.Pa * 1000) / pc).toFixed(1)}배 (모세관 ${(pc / 1000).toFixed(2)} kPa + 가압)` : '모세관 압력에 더해지는 보조 압력';
    $('volHint').textContent = `펌프 ${Math.round(P.vol * 1000 / NL_STEP).toLocaleString()} 스텝 · 권장 ${recVol(P.h, P.layout)} μL`;
    th.needleSet = P.ntemp;
    if (S === 'DONE' || isActive()) { if (th.Tset !== P.T) { th.Tset = P.T; if (S === 'DONE') ev('info', `설정 온도 변경 → ${P.T} °C`); } }
    renderPreflight(); saveLocal();
  }
  const onParam = () => { updatePredict(); if (!isActive()) resetSim(); };
  $('temp').addEventListener('input', (e) => { P.T = +e.target.value; onParam(); });
  $('press').addEventListener('input', (e) => { P.Pa = +e.target.value; onParam(); });
  $('vol').addEventListener('input', (e) => { P.vol = +e.target.value; onParam(); });
  $('ntemp').addEventListener('input', (e) => { P.ntemp = +e.target.value; updatePredict(); });
  $('volAuto').addEventListener('click', () => { P.vol = recVol(P.h, P.layout); $('vol').value = P.vol; onParam(); });
  function seg(id, key, conv) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b || b.disabled) return;
      setSeg(id, b.dataset.v); P[key] = conv(b.dataset.v);
      if (key === 'h' || key === 'layout') { P.vol = recVol(P.h, P.layout); $('vol').value = P.vol; }
      onParam();
    });
  }
  const setSeg = (id, v) => { for (const x of $(id).querySelectorAll('button')) x.setAttribute('aria-pressed', x.dataset.v === String(v) ? 'true' : 'false'); };
  seg('gap', 'h', Number); seg('pat', 'pattern', String); seg('lay', 'layout', String);
  function applyRecipe(r) {
    for (const k of Object.keys(P)) if (r[k] !== undefined) P[k] = r[k];
    $('temp').value = P.T; $('press').value = P.Pa; $('vol').value = P.vol; $('ntemp').value = P.ntemp;
    setSeg('gap', P.h); setSeg('pat', P.pattern); setSeg('lay', P.layout);
    onParam();
  }
  function saveLocal() { try { localStorage.setItem('ufsim.recipe', JSON.stringify(P)); } catch (e) { /* storage unavailable */ } }
  function loadLocal() { try { const r = JSON.parse(localStorage.getItem('ufsim.recipe') || 'null'); if (r) applyRecipe(r); } catch (e) { /* ignore */ } }
  function download(name, text, type) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  $('saveRecipe').addEventListener('click', () => { download(`recipe_${P.T}C_${P.h}um_${P.pattern}.json`, JSON.stringify({ app: 'underfill-sim', version: 2, ...P }, null, 2), 'application/json'); ev('info', '레시피 저장'); });
  $('loadRecipe').addEventListener('click', () => $('recipeFile').click());
  $('recipeFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { const r = JSON.parse(await f.text()); applyRecipe(r); ev('info', `레시피 불러오기 · ${f.name}`); }
    catch (err) { ev('warn', '레시피 파일을 읽을 수 없습니다'); }
    e.target.value = '';
  });

  function updateButtons() {
    const busy = isActive() || S === 'ABORT' || l9busy;
    for (const el of document.querySelectorAll('.panel input[type=range], .seg button, #volAuto, #loadRecipe')) el.disabled = busy;
    const pf = preflight();
    $('run').disabled = busy || S === 'ALARM' || pf.some(([lv]) => lv === 'fail');
    $('stop').disabled = !isActive();
    $('runL9').disabled = busy || S === 'ALARM';
    $('swapFuse').disabled = th.fuse;
  }

  // =====================================================================
  // run control
  // =====================================================================
  function capCellsFor(vol) { return (vol * 1e-9 * GAP_SHARE) / (CELL_AREA * P.h * 1e-6); }
  function resetSim() { st = E.create({ ...P, h: P.h * 1e-6, Pa: P.Pa * 1000, seed, capCells: capCellsFor(P.vol) }); hist = []; result = null; drawAll(true); }
  $('run').addEventListener('click', () => {
    if ($('run').disabled) return;
    seed = (seed * 48271) % 2147483647;
    resetSim();
    th.Tset = P.T; th.needleSet = P.ntemp; th.enabled = true; th.needleOn = true;
    runStartMt = mt; tHist = []; stableT = 0; waitT = 0; pumpP = 0; dispensedNow = 0;
    ev('info', `실행 · ${P.T} °C · ${P.Pa.toFixed(1)} kPa · ${P.h} μm · ${P.pattern} · ${P.layout} · ${P.vol.toFixed(1)} μL`);
    setState('PREHEAT');
    speed = Math.max(1, predFill(P) / 9);
  });
  $('stop').addEventListener('click', () => {
    if (!isActive()) return;
    if (st && !result) logAborted('USER_STOP');
    th.enabled = false; th.needleOn = false;
    ev('warn', '사용자 중지 · 히터 OFF, 니들 복귀');
    setState('ABORT');
  });
  $('estop').addEventListener('click', () => {
    F.estop = !F.estop; $('estop').setAttribute('aria-pressed', String(F.estop));
    $('estop').textContent = F.estop ? '비상정지 해제' : '비상정지';
    ev(F.estop ? 'alarm' : 'info', F.estop ? '비상정지 버튼 눌림' : '비상정지 버튼 해제 (RESET 필요)');
    updateButtons();
  });

  // ---------- fault injection ----------
  for (const cb of document.querySelectorAll('#faults input')) {
    cb.addEventListener('change', () => {
      const k = cb.dataset.f, on = cb.checked;
      if (k === 'door' || k === 'clog') F[k] = on;
      else if (k === 'syringeLow') { if (on) { syringe = 4; ev('warn', '고장 주입 · 시린지 잔량 4 μL'); } cb.checked = false; renderPreflight(); updateButtons(); return; }
      else th.faults[k] = on;
      const names = { door: '도어 열림', sensorOpen: 'Pt100 단선', mosfetShort: '히터 MOSFET 단락', mcuHang: 'MCU 정지', comparatorFail: '과열 비교기 고장', needleFail: '니들 히터 고장', clog: '노즐 막힘' };
      ev(on ? 'warn' : 'info', `고장 ${on ? '주입' : '해제'} · ${names[k]}`);
      if (k === 'mcuHang' && !on) { heartbeatLost = 0; ev('info', 'MCU 재시작 · 하트비트 복구'); }
      renderPreflight(); updateButtons();
    });
  }
  $('clearFaults').addEventListener('click', () => {
    for (const cb of document.querySelectorAll('#faults input')) if (cb.checked) { cb.checked = false; cb.dispatchEvent(new Event('change')); }
  });
  $('swapSyringe').addEventListener('click', () => { syringe = SYRINGE_FULL; ev('info', '시린지 교체 · 1000 μL'); renderPreflight(); updateButtons(); });
  $('swapFuse').addEventListener('click', () => { th.fuse = true; ev('info', '온도 퓨즈 교체'); renderPreflight(); updateButtons(); showAlarm(); });

  // =====================================================================
  // main loop
  // =====================================================================
  let last = performance.now();
  function tick(now) {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    let dtm = dt * TS;                                        // machine seconds this frame
    if (S === 'FLOW' && st && !st.done) {
      const t0 = performance.now(), before = st.t, target = st.t + dt * speed;
      while (!st.done && st.t < target && performance.now() - t0 < 12) E.step(st, target - st.t);
      dtm = st.t - before;
      hist.push([st.t, st.fill]);
    }
    stepThermal(dtm);
    mt += dtm;
    supervise(dt, dtm);
    advance(dt, dtm);
    drawAll();
    requestAnimationFrame(tick);
  }
  function stepThermal(dtm) {
    thAcc += dtm;
    let n = 0;
    while (thAcc >= TH.DT && n < 600) {
      thAcc -= TH.DT; n++;
      // hardware interlocks act on K1 directly (NC chain)
      if (F.door || F.estop) th.k1 = false;
      const trips = TH.step(th);
      for (const t of trips) raise(t, `실제 온도 ${th.T.toFixed(1)} °C`);
    }
    if (n === 600) thAcc = 0;
    const tRel = runStartMt === null ? mt : mt - runStartMt;
    if (mt - lastTPush >= 1 || lastTPush < 0) {
      lastTPush = mt;
      const linkOk = th.sensorOk && !th.faults.mcuHang;   // PC receives temperature only while the MCU is alive
      tHist.push([mt, linkOk ? th.meas : NaN, th.enabled ? th.Tset : NaN, th.P, th.T]);
      if (runStartMt === null || S === 'IDLE') { const cut = mt - 400; while (tHist.length && tHist[0][0] < cut) tHist.shift(); }
      if (tHist.length > 4000) tHist.splice(0, tHist.length - 4000);
    }
    return tRel;
  }
  function supervise(dt, dtm) {
    if (F.estop) raise('ESTOP');
    if (F.door && (isActive() || th.enabled || S === 'DONE')) raise('DOOR_OPEN');
    // MCU heartbeat seen by PC (real seconds)
    if (th.faults.mcuHang) { heartbeatLost += dt; if (heartbeatLost > 2) raise('MCU_TIMEOUT'); } else heartbeatLost = 0;
    if (S === 'ALARM') $('alMsg').textContent = resetBlock() || 'RESET 가능';
    updateButtonsThrottled();
  }
  let ubT = 0; function updateButtonsThrottled() { if (++ubT % 10 === 0) { renderPreflight(); updateButtons(); } }

  function advance(dt, dtm) {
    if (th.faults.mcuHang && S !== 'ALARM') return;           // firmware frozen: sequence stops where it is
    phaseT += dt;
    if (S === 'PREHEAT') {
      if (th.sensorOk && Math.abs(th.meas - th.Tset) <= 1) { setState('STABLE', `±1 °C 도달 (${(mt - runStartMt).toFixed(0)} s)`); stableT = 0; }
    } else if (S === 'STABLE') {
      if (!th.sensorOk || Math.abs(th.meas - th.Tset) > 1) { setState('PREHEAT', '±1 °C 이탈 · 안정화 타이머 초기화'); }
      else { stableT += dtm; if (stableT >= STABLE_HOLD) setState('HOME', `±1 °C ${STABLE_HOLD} s 유지 확인`); }
    } else if (S === 'HOME') { if (phaseT > PH.home) setState('MOVE', false); }
    else if (S === 'MOVE') {
      if (phaseT > PH.move) {
        if (th.Tn < NEEDLE_MIN) { waitT = 0; setState('NEEDLE_WAIT', `니들 ${th.Tn.toFixed(0)} °C < ${NEEDLE_MIN} °C · 펌프 잠금`); }
        else setState('DISPENSE', `니들 ${th.Tn.toFixed(0)} °C`);
      }
    } else if (S === 'NEEDLE_WAIT') {
      waitT += dtm;
      if (th.Tn >= NEEDLE_MIN) setState('DISPENSE', `니들 ${th.Tn.toFixed(0)} °C 도달 · 펌프 잠금 해제`);
      else if (waitT > NEEDLE_WAIT_MAX) raise('NEEDLE_COLD', `니들 ${th.Tn.toFixed(0)} °C, ${NEEDLE_WAIT_MAX} s 대기 초과`);
    } else if (S === 'DISPENSE') {
      const k = Math.min(1, phaseT / PH.dispense);
      // syringe pressure: Hagen–Poiseuille through the heated needle (scaled to report §5.2: 65 kPa @ 0.81 Pa·s)
      const muN = E.muT(th.Tn);
      const base = 65e3 * muN / 0.81;
      pumpP = F.clog ? base + 1.2e6 * Math.max(0, k - 0.25) : base;
      dispensedNow = P.vol * k;
      if (pumpP > PUMP_LIMIT) { syringe -= dispensedNow; raise('PUMP_STALL', `추정 압력 ${(pumpP / 1e6).toFixed(2)} MPa, 토출 ${dispensedNow.toFixed(1)} / ${P.vol.toFixed(1)} μL`); return; }
      if (k >= 1) { syringe -= P.vol + PURGE; ev('info', `토출 완료 · ${P.vol.toFixed(1)} μL (${Math.round(P.vol * 1000 / NL_STEP)} 스텝), 최대 압력 ${(pumpP / 1e3).toFixed(0)} kPa`); setState('FLOW'); }
    } else if (S === 'FLOW') {
      if (st.done) { finish(); setState('RETRACT', false); }
    } else if (S === 'RETRACT') { if (phaseT > PH.retract) setState('DONE'); }
    else if (S === 'ABORT') { if (phaseT > PH.retract) setState('IDLE'); }
  }

  // =====================================================================
  // results
  // =====================================================================
  let runNo = 0; const records = [];
  function judge(s, stx, vol, h, lay) {
    const gv = gapVol(h, lay);
    const inGap = stx.fluidCells * CELL_AREA * h * 1e-6 * 1e9;
    const fillet = (vol - inGap) / gv;
    let grade;
    if (stx.gelled) grade = ['bad', '미충전 (겔화)'];
    else if (stx.starved && stx.fill < 0.98) grade = ['bad', '미충전 (토출 부족)'];
    else if (s.voidPct >= 2) grade = ['bad', '불량 (보이드)'];
    else if (fillet > 0.9) grade = ['mid', '필렛 과다'];
    else if (fillet < 0.1) grade = ['mid', '필렛 부족'];
    else if (s.voidPct >= 0.5) grade = ['mid', '주의 (보이드)'];
    else grade = ['good', '양호'];
    return { grade, fillet };
  }
  function finish() {
    const s = E.summary(st); result = s;
    const w = E.washburn(P.T, P.h * 1e-6, P.Pa * 1000);
    const j = judge(s, st, P.vol, P.h, P.layout);
    result.grade = j.grade; result.fillet = j.fillet;
    addRecord({ T: P.T, Pa: P.Pa, h: P.h, pattern: P.pattern, layout: P.layout, vol: P.vol, t: st.gelled || st.starved && st.fill < 0.98 ? NaN : st.t, theory: w, big: s.big, micro: s.micro, voidPct: s.voidPct, fill: st.fill, fillet: j.fillet, grade: j.grade, src: 'run' });
    ev(j.grade[0] === 'good' ? 'ok' : 'warn', `결과 · ${j.grade[1]} · 충전 ${(st.fill * 100).toFixed(1)} % · 보이드 ${s.voidPct.toFixed(2)} % · 필렛 ${(j.fillet * 100).toFixed(0)} %`);
    drawChart(true);
  }
  function logAborted(code) {
    addRecord({ T: P.T, Pa: P.Pa, h: P.h, pattern: P.pattern, layout: P.layout, vol: P.vol, t: NaN, theory: E.washburn(P.T, P.h * 1e-6, P.Pa * 1000), big: NaN, micro: NaN, voidPct: NaN, fill: st ? st.fill : 0, fillet: NaN, grade: ['bad', code === 'USER_STOP' ? '중지' : '알람 중단'], src: 'run', note: code });
    result = { aborted: true };
  }
  const LAY = { none: '없음', square: '정방', stagger: '엇갈림' };
  function addRecord(r) {
    runNo++; r.no = runNo; records.push(r);
    const tr = document.createElement('tr');
    const f = (v, d = 2) => isFinite(v) ? v.toFixed(d) : '–';
    tr.innerHTML = `<td>${r.no}${r.src === 'L9' ? '<span class="tag"> L9</span>' : ''}</td><td class="cond">${r.T}°C · ${r.Pa.toFixed(1)}kPa · ${r.h}μm · ${r.pattern} · ${LAY[r.layout]} · ${r.vol.toFixed(1)}μL</td>` +
      `<td>${isFinite(r.t) ? fmtT(r.t) : '–'}</td><td>${fmtT(r.theory)}</td><td>${isFinite(r.big) ? r.big + ' + ' + r.micro : '–'}</td><td>${isFinite(r.voidPct) ? f(r.voidPct) + '%' : '–'}</td><td>${isFinite(r.fillet) ? (r.fillet * 100).toFixed(0) + '%' : '–'}</td>` +
      `<td><span class="chip ${r.grade[0]}">${r.grade[1]}</span></td>`;
    $('log').prepend(tr); $('logEmpty').hidden = true;
  }
  $('clear').addEventListener('click', () => { $('log').innerHTML = ''; records.length = 0; runNo = 0; $('logEmpty').hidden = false; });
  $('csv').addEventListener('click', () => {
    if (!records.length) { ev('warn', '내보낼 기록이 없습니다'); return; }
    const head = ['no', 'source', 'T_C', 'P_kPa', 'gap_um', 'pattern', 'layout', 'volume_uL', 'fill_time_s', 'washburn_s', 'fill_ratio', 'voids_big', 'voids_micro', 'void_area_pct', 'fillet_pct', 'grade'];
    const rows = records.map((r) => [r.no, r.src, r.T, r.Pa, r.h, r.pattern, r.layout, r.vol, r.t, r.theory, r.fill, r.big, r.micro, r.voidPct, r.fillet * 100, r.grade[1]]
      .map((v) => typeof v === 'number' ? (isFinite(v) ? +v.toFixed(4) : '') : `"${String(v).replace(/"/g, '""')}"`).join(','));
    download('underfill_runs.csv', '﻿' + head.join(',') + '\n' + rows.join('\n'), 'text/csv');
    ev('info', `CSV 내보내기 · ${records.length}건`);
  });

  // =====================================================================
  // L9 orthogonal array (report §7.2)
  // =====================================================================
  const L9 = [[1, 1, 1, 1], [1, 2, 2, 2], [1, 3, 3, 3], [2, 1, 2, 3], [2, 2, 3, 1], [2, 3, 1, 2], [3, 1, 3, 2], [3, 2, 1, 3], [3, 3, 2, 1]];
  const LV = { A: [60, 80, 100], B: [25, 50, 100], C: ['I', 'L', 'U'], D: ['none', 'square', 'stagger'] };
  let l9busy = false, l9res = [], efMetric = 'time';
  $('runL9').addEventListener('click', () => {
    if (l9busy) return;
    l9busy = true; l9res = []; updateButtons();
    $('l9body').innerHTML = L9.map((r, i) => `<tr id="l9r${i}"><td>${i + 1}</td><td>${LV.A[r[0] - 1]} °C</td><td>${LV.B[r[1] - 1]} μm</td><td>${LV.C[r[2] - 1]}</td><td>${LAY[LV.D[r[3] - 1]]}</td><td>…</td><td></td><td></td></tr>`).join('');
    ev('info', 'L9 자동 실행 시작 (9회)');
    let i = 0, sim = null, cfg = null;
    const work = () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 25) {
        if (!sim) {
          if (i >= 9) { l9busy = false; updateButtons(); drawEffects(); ev('ok', 'L9 완료 · 주효과 분석 갱신'); return; }
          const r = L9[i];
          cfg = { T: LV.A[r[0] - 1], h: LV.B[r[1] - 1], pattern: LV.C[r[2] - 1], layout: LV.D[r[3] - 1], Pa: 0 };
          cfg.vol = recVol(cfg.h, cfg.layout);
          sim = E.create({ T: cfg.T, Pa: 0, h: cfg.h * 1e-6, pattern: cfg.pattern, layout: cfg.layout, seed: 101 + i, capCells: (cfg.vol * 1e-9 * GAP_SHARE) / (CELL_AREA * cfg.h * 1e-6) });
          $(`l9r${i}`).children[5].textContent = '계산 중';
        }
        E.step(sim, 1e9);
        if (sim.done) {
          const s = E.summary(sim), j = judge(s, sim, cfg.vol, cfg.h, cfg.layout);
          const rec = { ...cfg, t: sim.t, theory: E.washburn(cfg.T, cfg.h * 1e-6, 0), big: s.big, micro: s.micro, voidPct: s.voidPct, fill: sim.fill, fillet: j.fillet, grade: j.grade, src: 'L9' };
          l9res.push({ run: L9[i], ...rec }); addRecord(rec);
          const row = $(`l9r${i}`).children;
          row[5].textContent = sim.gelled ? '겔화' : fmtT(sim.t); row[6].textContent = s.voidPct.toFixed(2) + '%';
          row[7].innerHTML = `<span class="chip ${j.grade[0]}">${j.grade[1]}</span>`;
          i++; sim = null; $('l9prog').style.width = (i / 9 * 100) + '%';
          drawEffects();
        }
      }
      setTimeout(work, 0);
    };
    $('l9prog').style.width = '0%'; work();
  });
  const efTabs = (m) => { efMetric = m; $('efTime').setAttribute('aria-selected', String(m === 'time')); $('efVoid').setAttribute('aria-selected', String(m === 'void')); drawEffects(); };
  $('efTime').addEventListener('click', () => efTabs('time')); $('efVoid').addEventListener('click', () => efTabs('void'));

  // =====================================================================
  // drawing helpers
  // =====================================================================
  function fit(cv, w, h) {
    const r = Math.min(window.devicePixelRatio || 1, 2), cw = cv.clientWidth || w;
    const W = Math.round(cw * r), H = Math.round(cw * h / w * r);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const c = cv.getContext('2d'); c.setTransform(W / w, 0, 0, H / h, 0, 0); return c;
  }
  let hexCache = {};
  function rgb(hex) {
    if (hexCache[hex]) return hexCache[hex];
    const m = hex.replace('#', ''); const v = m.length === 3 ? m.split('').map((x) => x + x).join('') : m;
    return (hexCache[hex] = [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)]);
  }
  const mix = (a, b, t) => { const A = rgb(a), B = rgb(b); return `rgb(${A.map((x, i) => Math.round(x + (B[i] - x) * t)).join(',')})`; };
  function rr(c, x, y, w, h, r) { c.beginPath(); c.roundRect ? c.roundRect(x, y, w, h, r) : c.rect(x, y, w, h); }
  const ease = (t) => t < 0 ? 0 : t > 1 ? 1 : t * t * (3 - 2 * t);
  const niceMax = (v) => { const p = Math.pow(10, Math.floor(Math.log10(v))); for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p; return 10 * p; };
  const fmtTick = (t) => t < 120 ? (Math.round(t * 10) / 10) + 's' : t < 7200 ? (Math.round(t / 6) / 10) + '분' : (Math.round(t / 360) / 10) + 'h';

  const PARK = { x: 650, y: 210 }, DIE = { x0: 330, x1: 490 };
  const edgesFor = (p) => p === 'I' ? ['L'] : p === 'L' ? ['L', 'B'] : ['T', 'L', 'B'];
  let needleFreeze = null;
  function needleState() {
    if (S === 'ALARM' || (th.faults.mcuHang && isActive())) return needleFreeze || { x: PARK.x, y: PARK.y, on: false };
    const edges = edgesFor(P.pattern), startX = DIE.x0 - 10;
    let n;
    if (S === 'HOME') { const k = ease(phaseT / PH.home); n = { x: PARK.x + (700 - PARK.x) * Math.sin(k * Math.PI) * 0.3, y: PARK.y - 20 * Math.sin(k * Math.PI), on: false }; }
    else if (S === 'MOVE') { const k = ease(phaseT / PH.move); n = { x: PARK.x + (startX - PARK.x) * k, y: PARK.y + (306 - PARK.y) * ease((phaseT - 0.6) / 0.6), on: false }; }
    else if (S === 'NEEDLE_WAIT') n = { x: startX, y: 306, on: false };
    else if (S === 'DISPENSE') {
      const k = Math.min(1, phaseT / PH.dispense), sg = Math.min(edges.length - 1, Math.floor(k * edges.length)), sk = k * edges.length - sg;
      const e = edges[sg]; let x = startX;
      if (e === 'B') x = DIE.x0 + (DIE.x1 - DIE.x0) * sk; if (e === 'T') x = DIE.x1 - (DIE.x1 - DIE.x0) * sk;
      n = { x, y: 306, on: !F.clog || k < 0.3, k, edge: e, sk, seg: sg };
    } else if (S === 'FLOW') n = { x: startX, y: 306 - Math.min(60, phaseT * 120), on: false };
    else if (S === 'RETRACT' || S === 'ABORT') { const from = needleFreeze || { x: startX, y: 246 }; const k = ease(phaseT / PH.retract); n = { x: from.x + (PARK.x - from.x) * k, y: from.y + (PARK.y - from.y) * k, on: false }; }
    else n = { x: PARK.x, y: PARK.y, on: false };
    if (S !== 'RETRACT' && S !== 'ABORT') needleFreeze = { x: n.x, y: n.y, on: false };
    return n;
  }
  const dispensedFrac = () => S === 'DISPENSE' ? dispensedNow / Math.max(0.01, P.vol) : (S === 'FLOW' || S === 'RETRACT' || S === 'DONE') ? 1 : (S === 'ALARM' && st && (st.t > 0 || dispensedNow > 0)) ? Math.min(1, dispensedNow / Math.max(0.01, P.vol)) || (st.t > 0 ? 1 : 0) : 0;

  // ---------- machine side view ----------
  function drawMachine() {
    const c = fit($('machine'), 800, 520);
    c.clearRect(0, 0, 800, 520);
    const label = (t, x, y, al = 'left') => { c.fillStyle = C.muted; c.font = `500 13px ${C.fui}`; c.textAlign = al; c.fillText(t, x, y); };
    const temp = th.T;
    // enclosure + door
    c.strokeStyle = F.door ? C.danger : C.line; c.lineWidth = 2; c.setLineDash(F.door ? [10, 8] : []); rr(c, 30, 24, 740, 440, 10); c.stroke(); c.setLineDash([]);
    c.fillStyle = C.panel2; c.globalAlpha = 0.35; rr(c, 30, 24, 740, 440, 10); c.fill(); c.globalAlpha = 1;
    if (F.door) { c.fillStyle = C.danger; c.font = `700 13px ${C.fui}`; c.textAlign = 'center'; c.fillText('도어 열림', 400, 44); }
    // signal tower
    const lamp = (y, col, on) => { c.fillStyle = on ? col : mix(C.metalDark, col, 0.15); c.beginPath(); c.arc(752, y, 7, 0, 7); c.fill(); };
    c.fillStyle = C.metal; c.fillRect(749, 64, 6, 40);
    const blink = (performance.now() / 400 | 0) % 2 === 0;
    lamp(40, '#D9412F', S === 'ALARM' && blink); lamp(56, '#E9A23B', S === 'DONE' || S === 'IDLE' && th.enabled); lamp(72, '#3FAE6A', isActive());
    // base + HMI
    c.fillStyle = C.metalDark; rr(c, 60, 400, 680, 64, 6); c.fill();
    c.fillStyle = C.screen; rr(c, 590, 410, 140, 44, 4); c.fill();
    c.fillStyle = th.sensorOk ? C.screenInk : '#FF7A66'; c.font = `600 15px ${C.fdata}`; c.textAlign = 'right';
    c.fillText(th.sensorOk ? th.meas.toFixed(1) + ' °C' : 'SENS ERR', 722, 434);
    c.font = `500 10px ${C.fdata}`; c.textAlign = 'left'; c.fillStyle = C.muted; c.fillText('STAGE', 598, 422);
    c.fillStyle = th.k1 && th.fuse ? '#3FAE6A' : '#D9412F'; c.fillText(th.k1 && th.fuse ? 'K1 ON' : th.fuse ? 'K1 OFF' : 'FUSE', 598, 448);
    c.fillStyle = C.screenInk; c.textAlign = 'right'; c.fillText(th.P.toFixed(0) + ' W', 722, 448);
    // E-stop mushroom
    c.fillStyle = '#F2C230'; c.beginPath(); c.arc(100, 432, 18, 0, 7); c.fill();
    c.fillStyle = F.estop ? '#8F1D12' : '#D9412F'; c.beginPath(); c.arc(100, F.estop ? 434 : 430, 12, 0, 7); c.fill();
    label('E-STOP', 126, 437);
    // backlight
    const lightOn = ['DISPENSE', 'FLOW', 'RETRACT', 'DONE'].includes(S) || (S === 'ALARM' && st && st.t > 0);
    c.fillStyle = lightOn ? '#F3F7F5' : C.metal; rr(c, 250, 382, 320, 10, 3); c.fill();
    if (lightOn) { const g = c.createLinearGradient(0, 382, 0, 300); g.addColorStop(0, 'rgba(255,255,240,0.35)'); g.addColorStop(1, 'rgba(255,255,240,0)'); c.fillStyle = g; c.fillRect(255, 300, 310, 82); }
    // posts
    c.fillStyle = C.metal; c.fillRect(205, 350, 18, 50); c.fillRect(597, 350, 18, 50);
    // ITO heater glass, tint by temperature
    const heat = Math.max(0, Math.min(1, (temp - 25) / 125));
    c.fillStyle = mix(C.glass, '#E2552E', heat * 0.85); rr(c, 200, 338, 420, 12, 3); c.fill();
    if (heat > 0.05) { c.fillStyle = `rgba(233,120,40,${0.25 * heat})`; c.fillRect(200, 324, 420, 14); }
    if (temp > 150) { c.fillStyle = C.danger; c.font = `700 13px ${C.fui}`; c.textAlign = 'center'; c.fillText(`과열 ${temp.toFixed(0)} °C`, 410, 366); }
    // substrate glass
    c.fillStyle = C.glass; c.strokeStyle = C.glassEdge; c.lineWidth = 1.5; rr(c, 240, 322, 340, 16, 3); c.fill(); c.stroke();
    if (P.layout !== 'none') { c.fillStyle = C.metal; for (let i = 0; i < 11; i++) c.fillRect(DIE.x0 + 10 + i * 14, 314, 6, 8); }
    // underfill in gap
    const fill = st ? st.fill : 0, df = dispensedFrac();
    if (df > 0) {
      c.fillStyle = C.amberFill;
      const bead = Math.min(1, df * 1.5) * Math.min(1.4, P.vol / Math.max(0.5, recVol(P.h, P.layout)));
      c.beginPath(); c.moveTo(DIE.x0 - 22 * bead, 322); c.quadraticCurveTo(DIE.x0 - 4, 314, DIE.x0, 300 + 14 * (1 - Math.min(1, bead))); c.lineTo(DIE.x0, 322); c.fill();
      c.fillRect(DIE.x0, 312, (DIE.x1 - DIE.x0) * fill, 10);
      if (result && result.fillet > 0 && fill > 0.97) { const fw = Math.min(30, 16 * result.fillet / 0.5); c.beginPath(); c.moveTo(DIE.x1, 300 + 12 * (1 - Math.min(1, result.fillet))); c.quadraticCurveTo(DIE.x1 + fw * 0.4, 318, DIE.x1 + fw, 322); c.lineTo(DIE.x1, 322); c.fill(); }
    }
    // die (glass)
    c.fillStyle = C.glass; c.strokeStyle = C.glassEdge; c.globalAlpha = 0.9; rr(c, DIE.x0, 298, DIE.x1 - DIE.x0, 14, 2); c.fill(); c.globalAlpha = 1; c.stroke();
    // side camera
    c.fillStyle = C.metalDark; rr(c, 670, 296, 56, 26, 4); c.fill(); c.fillStyle = C.ink; c.fillRect(660, 302, 10, 14);
    if (lightOn) { c.strokeStyle = C.teal; c.setLineDash([4, 5]); c.lineWidth = 1; c.beginPath(); c.moveTo(660, 309); c.lineTo(DIE.x1 + 18, 300); c.moveTo(660, 309); c.lineTo(DIE.x1 + 18, 324); c.stroke(); c.setLineDash([]); }
    // top camera
    c.fillStyle = C.metalDark; rr(c, 380, 118, 60, 46, 5); c.fill(); c.fillStyle = C.ink; rr(c, 392, 164, 36, 26, 3); c.fill();
    const rec = S === 'FLOW';
    if (rec || lightOn) { c.strokeStyle = C.teal; c.setLineDash([5, 6]); c.lineWidth = 1.2; c.beginPath(); c.moveTo(398, 190); c.lineTo(DIE.x0 - 4, 296); c.moveTo(422, 190); c.lineTo(DIE.x1 + 4, 296); c.stroke(); c.setLineDash([]); }
    if (rec) { c.fillStyle = C.danger; c.beginPath(); c.arc(432, 130, 5, 0, 7); c.fill(); }
    // gantry
    c.fillStyle = C.metal; rr(c, 60, 56, 680, 14, 4); c.fill();
    const n = needleState(); const gx = n.x, tipY = n.y;
    c.fillStyle = C.metalDark; rr(c, gx - 46, 70, 92, 26, 4); c.fill();
    c.fillStyle = C.metal; c.fillRect(gx + 24, 96, 10, Math.max(10, tipY - 200));
    const bodyTop = tipY - 188;
    c.fillStyle = (S === 'ALARM' && alarms.includes('PUMP_STALL')) ? C.danger : C.metalDark; rr(c, gx - 30, bodyTop, 44, 54, 4); c.fill();
    c.fillStyle = C.screenInk; c.font = `600 9px ${C.fdata}`; c.textAlign = 'center'; c.fillText('PUMP', gx - 8, bodyTop + 24);
    if (S === 'DISPENSE' || alarms.includes('PUMP_STALL')) c.fillText((pumpP / 1000).toFixed(0) + 'kPa', gx - 8, bodyTop + 38);
    // syringe barrel: level shows remaining volume
    const bx = gx - 18, by = bodyTop + 58, bh = 96;
    c.fillStyle = C.glass; c.strokeStyle = C.glassEdge; c.lineWidth = 1.2; rr(c, bx, by, 20, bh, 3); c.fill(); c.stroke();
    const lvl = Math.max(0, Math.min(1, (syringe - (S === 'DISPENSE' ? dispensedNow : 0)) / SYRINGE_FULL));
    const used = 1 - lvl;
    c.fillStyle = syringe < 20 ? C.danger : C.amberFill; c.fillRect(bx + 2, by + 6 + (bh - 8) * used, 16, (bh - 8) * lvl);
    c.fillStyle = C.metal; c.fillRect(bx + 1, by + (bh - 8) * used, 18, 6);
    // heated needle (colour by needle temperature)
    const nh = Math.max(0, Math.min(1, (th.Tn - 25) / 75));
    c.fillStyle = mix(C.metal, '#E2552E', nh * 0.8); c.fillRect(gx - 10, by + bh, 4, tipY - (by + bh));
    if (n.on) { c.fillStyle = C.amberFill; c.beginPath(); c.arc(gx - 8, tipY + 3, 3, 0, 7); c.fill(); }
    if (F.clog && (S === 'DISPENSE' || alarms.includes('PUMP_STALL'))) { c.fillStyle = C.danger; c.beginPath(); c.arc(gx - 8, tipY - 2, 4, 0, 7); c.fill(); }
    const lx = gx > 520 ? gx - 52 : gx + 40, la = gx > 520 ? 'right' : 'left';
    label('시린지 펌프 · 가열 니들', lx, bodyTop + 20, la);
    label(`니들 ${th.Tn.toFixed(0)} °C`, lx, bodyTop + 38, la);
    label('상부 카메라', 452, 146);
    label('측면 카메라', 726, 290, 'right');
    label('유리 다이 / 기판', 240, 290);
    label('ITO 투명 히터', 200, 380);
    label('LED 백라이트', 410, 378, 'center');
    label('XYZ 갠트리', 64, 50);
  }

  // ---------- top camera view ----------
  const off = document.createElement('canvas'); off.width = N; off.height = N; const octx = off.getContext('2d'); const img = octx.createImageData(N, N);
  function drawCamera() {
    const c = fit($('camera'), 600, 600);
    const pad = 70, Sz = 600 - 2 * pad, cell = Sz / N;
    const lit = ['DISPENSE', 'FLOW', 'RETRACT', 'DONE'].includes(S) || (S === 'ALARM' && st && st.t > 0);
    c.fillStyle = lit ? '#DCE6E4' : '#3A464E'; c.fillRect(0, 0, 600, 600);
    if (!st) return;
    const empty = rgb(lit ? '#E8EFEE' : '#55636C'), fl = rgb('#E9A23B'), fl2 = rgb('#C97F14'), vd = rgb('#FFFFFF');
    const d = img.data;
    for (let i = 0; i < N * N; i++) {
      const s = st.s[i]; let col = empty;
      if (s === 1) col = fl; else if (s === 3) col = vd;
      else if (s === 0 && st.f[i] > 0) { const k = st.f[i]; col = [empty[0] + (fl2[0] - empty[0]) * k, empty[1] + (fl2[1] - empty[1]) * k, empty[2] + (fl2[2] - empty[2]) * k]; }
      d[i * 4] = col[0]; d[i * 4 + 1] = col[1]; d[i * 4 + 2] = col[2]; d[i * 4 + 3] = 255;
    }
    octx.putImageData(img, 0, 0);
    c.imageSmoothingEnabled = true; c.drawImage(off, pad, pad, Sz, Sz);
    // dispensed bead outside the die edges (width ~ volume)
    const df = dispensedFrac(), edges = edgesFor(P.pattern);
    const bw = Math.max(6, Math.min(30, 18 * P.vol / Math.max(0.5, recVol(P.h, P.layout)))) * (st.starved ? 0.35 : 1);
    c.fillStyle = '#E9A23B';
    edges.forEach((e, k) => {
      const share = Math.max(0, Math.min(1, df * edges.length - k)); if (share <= 0) return;
      if (e === 'L') c.fillRect(pad - bw - 3, pad, bw, Sz * share);
      if (e === 'B') c.fillRect(pad, pad + Sz + 3, Sz * share, bw);
      if (e === 'T') c.fillRect(pad + Sz * (1 - share), pad - bw - 3, Sz * share, bw);
    });
    if (result && !result.aborted && result.fillet > 0 && st.fill > 0.97) { const fw = Math.min(40, 12 * result.fillet / 0.5); c.fillStyle = result.fillet > 0.9 ? 'rgba(201,90,20,0.75)' : 'rgba(233,162,59,0.6)'; c.fillRect(pad + Sz + 3, pad, fw, Sz); }
    // bumps
    c.fillStyle = 'rgba(40,54,62,0.85)';
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = y * N + x; if (st.s[i] !== 2) continue;
      if (x + 1 < N && st.s[i + 1] === 2 && y + 1 < N && st.s[i + N] === 2 && (x === 0 || st.s[i - 1] !== 2) && (y === 0 || st.s[i - N] !== 2)) {
        c.beginPath(); c.arc(pad + (x + 1) * cell, pad + (y + 1) * cell, cell * 1.05, 0, 7); c.fill();
      }
    }
    const v = E.countVoids(st);
    c.strokeStyle = '#C0392B'; c.lineWidth = 2;
    for (const b of v.list) { const r = Math.max(4, Math.sqrt(b.n / Math.PI) * cell + 3); c.beginPath(); c.arc(pad + (b.x + 0.5) * cell, pad + (b.y + 0.5) * cell, r, 0, 7); c.stroke(); }
    c.strokeStyle = 'rgba(30,45,55,0.7)'; c.lineWidth = 2; c.strokeRect(pad, pad, Sz, Sz);
    const n = needleState();
    if (n.on && S === 'DISPENSE') {
      let px = pad - bw / 2, py = pad;
      if (n.edge === 'L') { px = pad - bw / 2 - 3; py = pad + Sz * n.sk; }
      if (n.edge === 'B') { px = pad + Sz * n.sk; py = pad + Sz + bw / 2 + 3; }
      if (n.edge === 'T') { px = pad + Sz * (1 - n.sk); py = pad - bw / 2 - 3; }
      c.strokeStyle = '#13202B'; c.lineWidth = 3; c.beginPath(); c.arc(px, py, 10, 0, 7); c.stroke();
    }
    // HUD
    c.fillStyle = 'rgba(15,26,33,0.78)'; rr(c, 12, 12, 200, 34, 6); c.fill();
    c.fillStyle = '#D7E4E8'; c.font = `600 15px ${C.fdata}`; c.textAlign = 'left';
    c.fillText((S === 'FLOW' ? '● REC ' : '  ') + 't = ' + st.t.toFixed(1) + ' s', 22, 34);
    rr(c, 600 - 172, 12, 160, 34, 6); c.fillStyle = 'rgba(15,26,33,0.78)'; c.fill();
    c.fillStyle = '#D7E4E8'; c.textAlign = 'right'; c.fillText('충전 ' + (st.fill * 100).toFixed(1) + ' %', 600 - 22, 34);
    c.fillStyle = '#13202B'; c.fillRect(600 - pad - Sz / 10, 600 - 30, Sz / 10, 4);
    c.font = `500 13px ${C.fui}`; c.textAlign = 'right'; c.fillText('1 mm', 600 - pad, 600 - 38);
    const banner = (txt, sub) => { c.fillStyle = 'rgba(178,58,46,0.92)'; rr(c, 120, 262, 360, sub ? 76 : 60, 8); c.fill(); c.fillStyle = '#fff'; c.textAlign = 'center'; c.font = `700 20px ${C.fui}`; c.fillText(txt, 300, 298); if (sub) { c.font = `500 13px ${C.fui}`; c.fillText(sub, 300, 322); } };
    if (st.gelled) banner('겔화 · 유동 정지');
    else if (st.starved && st.fill < 0.98 && st.done) banner('토출량 소진 · 미충전', `충전 ${(st.fill * 100).toFixed(0)} %에서 공급 중단`);
    else if (S === 'ALARM') banner('알람 · 공정 중단', alarms[alarms.length - 1]);
  }

  // ---------- temperature chart ----------
  function drawTChart() {
    const c = fit($('tchart'), 800, 450);
    c.clearRect(0, 0, 800, 450);
    const L = 58, R = 54, T = 16, B = 46, W = 800 - L - R, H = 450 - T - B;
    if (!tHist.length) return;
    const t0 = tHist[0][0], t1 = Math.max(t0 + 60, tHist[tHist.length - 1][0]);
    let ymax = 40; for (const p of tHist) { if (isFinite(p[1])) ymax = Math.max(ymax, p[1]); if (isFinite(p[2])) ymax = Math.max(ymax, p[2]); ymax = Math.max(ymax, p[4]); }
    ymax = Math.min(200, Math.ceil((ymax + 15) / 20) * 20);
    const X = (t) => L + (t - t0) / (t1 - t0) * W, Y = (v) => T + H - (v - 20) / (ymax - 20) * H, YP = (p) => T + H - p / 100 * H;
    c.strokeStyle = C.line; c.lineWidth = 1; c.fillStyle = C.muted; c.font = `500 12px ${C.fdata}`;
    for (let v = 20; v <= ymax; v += ymax > 120 ? 40 : 20) { const y = Y(v); c.beginPath(); c.moveTo(L, y); c.lineTo(L + W, y); c.stroke(); c.textAlign = 'right'; c.fillText(v + '°C', L - 6, y + 4); }
    c.textAlign = 'left'; for (const p of [0, 50, 100]) c.fillText(p + 'W', L + W + 6, YP(p) + 4);
    const origin = runStartMt ?? t0, span = t1 - t0, stepT = niceMax(span / 6);
    for (let r = Math.ceil((t0 - origin) / stepT) * stepT; origin + r <= t1; r += stepT) { c.textAlign = 'center'; c.fillText(fmtTick(r), X(origin + r), T + H + 18); }
    c.font = `500 12px ${C.fui}`; c.fillText(runStartMt !== null ? '실행 후 장비 시간' : '장비 시간 (최근 400 s)', L + W / 2, 450 - 6);
    // protection limits
    if (ymax > 140) for (const [v, lb] of [[160, 'SW 160'], [170, 'HW 170'], [184, '퓨즈 184']]) { if (v > ymax) continue; c.strokeStyle = C.danger; c.globalAlpha = 0.6; c.setLineDash([3, 4]); c.beginPath(); c.moveTo(L, Y(v)); c.lineTo(L + W, Y(v)); c.stroke(); c.setLineDash([]); c.globalAlpha = 1; c.fillStyle = C.danger; c.textAlign = 'left'; c.font = `600 11px ${C.fdata}`; c.fillText(lb, L + 4, Y(v) - 3); }
    // power area
    c.fillStyle = C.teal; c.globalAlpha = 0.18; c.beginPath(); c.moveTo(X(tHist[0][0]), YP(0));
    for (const p of tHist) c.lineTo(X(p[0]), YP(p[3])); c.lineTo(X(tHist[tHist.length - 1][0]), YP(0)); c.fill(); c.globalAlpha = 1;
    // ±1 band + setpoint
    let pen = false; c.strokeStyle = C.ink; c.lineWidth = 1.5; c.setLineDash([7, 5]); c.beginPath();
    for (const p of tHist) { if (isFinite(p[2])) { pen ? c.lineTo(X(p[0]), Y(p[2])) : c.moveTo(X(p[0]), Y(p[2])); pen = true; } else pen = false; }
    c.stroke(); c.setLineDash([]);
    c.fillStyle = C.ok; c.globalAlpha = 0.14;
    for (let k = 1; k < tHist.length; k++) { const p = tHist[k]; if (isFinite(p[2])) c.fillRect(X(tHist[k - 1][0]), Y(p[2] + 1), X(p[0]) - X(tHist[k - 1][0]) + 0.5, Y(p[2] - 1) - Y(p[2] + 1)); }
    c.globalAlpha = 1;
    // measured
    pen = false; c.strokeStyle = C.danger; c.lineWidth = 2.5; c.beginPath();
    for (const p of tHist) { if (isFinite(p[1])) { pen ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1])); pen = true; } else pen = false; }
    c.stroke();
    // true temperature when sensor is blind
    if (tHist.some((p) => !isFinite(p[1]))) { c.strokeStyle = C.danger; c.globalAlpha = 0.45; c.setLineDash([2, 3]); c.lineWidth = 1.5; c.beginPath(); tHist.forEach((p, k) => k ? c.lineTo(X(p[0]), Y(p[4])) : c.moveTo(X(p[0]), Y(p[4]))); c.stroke(); c.setLineDash([]); c.globalAlpha = 1; c.fillStyle = C.danger; c.font = `500 11px ${C.fui}`; c.textAlign = 'right'; c.fillText(th.faults.mcuHang ? '점선: 실제 온도 (MCU 정지로 PC 수신 불가)' : '점선: 실제 온도 (센서 단선으로 측정 불가)', L + W - 4, T + 14); }
    const lastp = tHist[tHist.length - 1];
    $('tTag').textContent = `Kp ${TH.PID.kp} · Ki ${TH.PID.ki} · FF · ${th.enabled ? '설정 ' + th.Tset + ' °C' : '히터 OFF'} · ${lastp[3].toFixed(0)} W`;
  }

  // ---------- fill / x²-t chart ----------
  let chartMode = 'fill';
  const tab = (m) => { chartMode = m; $('tabFill').setAttribute('aria-selected', String(m === 'fill')); $('tabX2').setAttribute('aria-selected', String(m === 'x2')); $('chartTitle').textContent = m === 'fill' ? '충전율 – 시간' : '선단 거리² – 시간 (점도 역산)'; drawChart(true); };
  $('tabFill').addEventListener('click', () => tab('fill')); $('tabX2').addEventListener('click', () => tab('x2'));
  function x2fit() {
    if (!st || st.pattern !== 'I' || st.front.length < 8) return null;
    const pts = st.front.filter(([, x]) => x > 0.05 * E.L && x < 0.8 * E.L);
    if (pts.length < 6) return null;
    let n = pts.length, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (const [t, x] of pts) { const y = x * x * 1e6; sx += t; sy += y; sxx += t * t; sxy += t * y; syy += y * y; }
    const k = (n * sxy - sx * sy) / (n * sxx - sx * sx), b = (sy - k * sx) / n;
    const r2 = Math.pow(n * sxy - sx * sy, 2) / ((n * sxx - sx * sx) * (n * syy - sy * sy));
    const kSI = k * 1e-6, h = st.h, muEff = (0.03 * h * Math.cos(Math.PI / 6) + h * h * st.Pa / 2 * 0) / (3 * kSI);
    // with applied pressure the driving term is (Pc+Pa): mu = h^2 (Pc+Pa) / (6 k)
    const muEffP = h * h * (E.pCap(h) + st.Pa) / (6 * kSI);
    return { pts, k, b, r2, mu: st.Pa > 0 ? muEffP : muEff, muTrue: E.muT(st.T) };
  }
  function drawChart(force) {
    if (!force && !(S === 'FLOW')) return;
    const c = fit($('chart'), 800, 450);
    c.clearRect(0, 0, 800, 450);
    const L = 64, R = 20, T = 18, B = 50, W = 800 - L - R, H = 450 - T - B;
    c.strokeStyle = C.line; c.lineWidth = 1; c.fillStyle = C.muted; c.font = `500 12px ${C.fdata}`;
    if (chartMode === 'fill') {
      $('chartLegend').innerHTML = '<span><i class="sw" style="background:var(--amber-fill)"></i>시뮬레이션 측정</span><span><i class="sw" style="background:var(--teal)"></i>Washburn 이론 (1변, 범프 무시)</span>';
      const w = E.washburn(P.T, P.h * 1e-6, P.Pa * 1000);
      const tEnd = hist.length ? hist[hist.length - 1][0] : 0;
      const tMax = niceMax(Math.max(w * 1.15, tEnd * 1.05, 1));
      const X = (t) => L + t / tMax * W, Y = (f) => T + H - f * H;
      for (let k = 0; k <= 4; k++) { const y = Y(k / 4); c.beginPath(); c.moveTo(L, y); c.lineTo(L + W, y); c.stroke(); c.textAlign = 'right'; c.fillText(k * 25 + '%', L - 8, y + 4); }
      for (let k = 0; k <= 5; k++) { const t = tMax * k / 5; c.textAlign = 'center'; c.fillText(fmtTick(t), X(t), T + H + 20); }
      c.font = `500 12px ${C.fui}`; c.fillText('충전 시간', L + W / 2, 450 - 8);
      c.strokeStyle = C.teal; c.lineWidth = 2.5; c.setLineDash([8, 6]); c.beginPath();
      for (let k = 0; k <= 120; k++) { const t = tMax * k / 120, f = Math.min(1, Math.sqrt(t / w)); k ? c.lineTo(X(t), Y(f)) : c.moveTo(X(t), Y(f)); }
      c.stroke(); c.setLineDash([]);
      if (st && isFinite(st.capCells)) { const cap = Math.min(1, st.capCells / OPEN_CELLS[P.layout]); if (cap < 1) { c.strokeStyle = C.danger; c.setLineDash([3, 4]); c.beginPath(); c.moveTo(L, Y(cap)); c.lineTo(L + W, Y(cap)); c.stroke(); c.setLineDash([]); c.fillStyle = C.danger; c.textAlign = 'right'; c.font = `600 11px ${C.fui}`; c.fillText(`토출량 한계 ${(cap * 100).toFixed(0)} %`, L + W - 4, Y(cap) - 4); } }
      if (hist.length > 1) {
        c.strokeStyle = C.amberFill; c.lineWidth = 3.5; c.beginPath();
        hist.forEach(([t, f], k) => k ? c.lineTo(X(t), Y(f)) : c.moveTo(X(t), Y(f))); c.stroke();
        const [tl, fl] = hist[hist.length - 1]; c.fillStyle = C.amberFill; c.beginPath(); c.arc(X(tl), Y(fl), 5, 0, 7); c.fill();
      }
      $('fitTxt').textContent = '';
    } else {
      $('chartLegend').innerHTML = '<span><i class="sw" style="background:var(--amber-fill)"></i>선단 위치 x² (영상 분석 4.4절 3단계)</span><span><i class="sw" style="background:var(--teal)"></i>선형 피팅 (5–80 % 구간)</span>';
      const fr = st && st.pattern === 'I' ? st.front : [];
      if (!st || st.pattern !== 'I') { c.textAlign = 'center'; c.font = `500 14px ${C.fui}`; c.fillText('x²–t 분석은 I자(1변) 도포에서만 정의됩니다', 400, 225); $('fitTxt').textContent = ''; return; }
      if (fr.length < 2) { c.textAlign = 'center'; c.font = `500 14px ${C.fui}`; c.fillText('충전이 진행되면 선단 데이터가 쌓입니다', 400, 225); $('fitTxt').textContent = ''; return; }
      const tMax = niceMax(fr[fr.length - 1][0] * 1.05), yMax = niceMax(Math.pow(fr[fr.length - 1][1] * 1e3, 2) * 1.05);
      const X = (t) => L + t / tMax * W, Y = (v) => T + H - v / yMax * H;
      for (let k = 0; k <= 4; k++) { const v = yMax * k / 4, y = Y(v); c.beginPath(); c.moveTo(L, y); c.lineTo(L + W, y); c.stroke(); c.textAlign = 'right'; c.fillText(Number.isInteger(v) ? String(v) : v.toFixed(1), L - 8, y + 4); }
      for (let k = 0; k <= 5; k++) { const t = tMax * k / 5; c.textAlign = 'center'; c.fillText(fmtTick(t), X(t), T + H + 20); }
      c.font = `500 12px ${C.fui}`; c.fillText('충전 시간', L + W / 2, 450 - 8);
      c.save(); c.translate(16, T + H / 2); c.rotate(-Math.PI / 2); c.textAlign = 'center'; c.fillText('x² (mm²)', 0, 0); c.restore();
      c.fillStyle = C.amberFill; const stepN = Math.max(1, Math.floor(fr.length / 120));
      for (let k = 0; k < fr.length; k += stepN) { const [t, x] = fr[k]; c.beginPath(); c.arc(X(t), Y(x * x * 1e6), 3, 0, 7); c.fill(); }
      const f = x2fit();
      if (f) {
        c.strokeStyle = C.teal; c.lineWidth = 2.5; c.beginPath(); c.moveTo(X(0), Y(f.b)); c.lineTo(X(tMax), Y(f.b + f.k * tMax)); c.stroke();
        const dev = (f.mu / f.muTrue - 1) * 100;
        $('fitTxt').textContent = `기울기 ${f.k.toFixed(4)} mm²/s · R² ${f.r2.toFixed(4)} · 역산 점도 ${fmtMu(f.mu)} (재료 μ(${st.T} °C) ${fmtMu(f.muTrue)}, ${dev >= 0 ? '+' : ''}${dev.toFixed(1)} % ${P.layout !== 'none' ? '← 범프 유동 저항 포함' : ''})`;
      } else $('fitTxt').textContent = '피팅에 필요한 데이터 수집 중';
    }
  }

  // ---------- L9 main effects ----------
  function drawEffects() {
    const c = fit($('effects'), 800, 350);
    c.clearRect(0, 0, 800, 350);
    if (!l9res.length) { c.fillStyle = C.muted; c.textAlign = 'center'; c.font = `500 14px ${C.fui}`; c.fillText('L9 자동 실행을 누르면 9회 결과로 인자별 주효과를 그립니다', 400, 175); $('efTxt').textContent = ''; return; }
    const keys = ['A', 'B', 'C', 'D'], names = { A: 'A 기판 온도', B: 'B 갭 높이', C: 'C 도포 패턴', D: 'D 범프 배열' };
    const lab = { A: ['60°C', '80°C', '100°C'], B: ['25μm', '50μm', '100μm'], C: ['I', 'L', 'U'], D: ['없음', '정방', '엇갈림'] };
    const val = (r) => efMetric === 'time' ? Math.log10(Math.max(0.1, r.t)) : r.voidPct;
    const means = keys.map((k, fi) => [0, 1, 2].map((lv) => { const g = l9res.filter((r) => r.run[fi] === lv + 1); return g.length ? g.reduce((a, r) => a + val(r), 0) / g.length : NaN; }));
    const all = means.flat().filter(isFinite);
    let lo = Math.min(...all), hi = Math.max(...all); if (hi - lo < 1e-6) { hi += 0.5; lo -= 0.5; } const padv = (hi - lo) * 0.15; lo -= padv; hi += padv; if (efMetric === 'void') lo = Math.max(0, lo);
    const L = 56, T = 28, B = 46, H = 350 - T - B, pw = (800 - L - 10) / 4;
    const Y = (v) => T + H - (v - lo) / (hi - lo) * H;
    c.strokeStyle = C.line; c.fillStyle = C.muted; c.font = `500 11px ${C.fdata}`; c.lineWidth = 1;
    for (let k = 0; k <= 4; k++) { const v = lo + (hi - lo) * k / 4, y = Y(v); c.beginPath(); c.moveTo(L, y); c.lineTo(800 - 10, y); c.stroke(); c.textAlign = 'right'; c.fillText(efMetric === 'time' ? fmtTick(Math.pow(10, v)) : v.toFixed(2) + '%', L - 6, y + 4); }
    const ranges = [];
    keys.forEach((k, fi) => {
      const x0 = L + fi * pw + 18, x1 = L + (fi + 1) * pw - 18, X = (lv) => x0 + (x1 - x0) * lv / 2;
      c.fillStyle = C.ink; c.font = `700 13px ${C.fui}`; c.textAlign = 'center'; c.fillText(names[k], (x0 + x1) / 2, 18);
      c.strokeStyle = C.teal; c.lineWidth = 2.5; c.beginPath(); means[fi].forEach((m, lv) => { if (!isFinite(m)) return; lv ? c.lineTo(X(lv), Y(m)) : c.moveTo(X(lv), Y(m)); }); c.stroke();
      means[fi].forEach((m, lv) => { if (!isFinite(m)) return; c.fillStyle = C.teal; c.beginPath(); c.arc(X(lv), Y(m), 5, 0, 7); c.fill(); c.fillStyle = C.muted; c.font = `500 12px ${C.fui}`; c.fillText(lab[k][lv], X(lv), 350 - B + 18); });
      const ok = means[fi].filter(isFinite); ranges.push([names[k], ok.length > 1 ? Math.max(...ok) - Math.min(...ok) : 0]);
    });
    if (l9res.length === 9) {
      ranges.sort((a, b) => b[1] - a[1]);
      $('efTxt').textContent = efMetric === 'time' ? `충전 시간 영향 순위 (log 범위): ${ranges.map(([n, r]) => `${n} ${r.toFixed(2)}`).join(' > ')}` : `보이드 영향 순위 (범위 %p): ${ranges.map(([n, r]) => `${n} ${r.toFixed(2)}`).join(' > ')}`;
    } else $('efTxt').textContent = `${l9res.length} / 9 완료`;
  }

  // ---------- live readouts ----------
  function drawLive() {
    if (st) {
      $('lvTime').textContent = fmtT(st.t);
      $('lvFill').textContent = (st.fill * 100).toFixed(1) + ' %';
      const x = st.t / st.tg; const mu = x >= 0.97 ? Infinity : st.mu0 / Math.pow(1 - x, 2);
      $('lvMu').textContent = isFinite(mu) ? fmtMu(mu) : '겔화';
      const v = result && !result.aborted ? result : E.countVoids(st);
      $('lvVoid').textContent = (v.big ?? 0) + ' + ' + (v.micro ?? 0) + (result && !result.aborted ? ` · ${result.voidPct.toFixed(2)}%` : '');
    }
    $('lvT').textContent = th.faults.mcuHang ? '수신 끊김' : th.sensorOk ? th.meas.toFixed(1) + ' °C' : 'ERR';
    $('kvT').classList.toggle('bad', !th.sensorOk || th.T > 150);
    $('lvP').textContent = th.P.toFixed(0) + ' W' + (th.k1 && th.fuse ? '' : ' (차단)');
    $('lvN').textContent = th.Tn.toFixed(0) + ' °C';
    $('kvN').classList.toggle('bad', th.needleOn && th.Tn < NEEDLE_MIN && ['MOVE', 'NEEDLE_WAIT'].includes(S));
    $('lvS').textContent = Math.max(0, syringe - (S === 'DISPENSE' ? dispensedNow : 0)).toFixed(1) + ' μL';
    $('kvS').classList.toggle('bad', syringe < P.vol + PURGE);
    $('camTag').textContent = S === 'FLOW' ? `×${speed >= 10 ? Math.round(speed) : speed.toFixed(1)} 배속 재생` : ['PREHEAT', 'STABLE'].includes(S) ? `예열 ×${TS} 배속` : '10 × 10 mm · 투과광';
  }
  let frame = 0;
  function drawAll(force) {
    drawMachine(); drawCamera();
    if (force || frame % 3 === 0) { drawLive(); drawChart(force); }
    if (force || frame % 6 === 0) drawTChart();
    frame++;
  }
  window.addEventListener('resize', () => { drawAll(true); drawEffects(); });

  // =====================================================================
  // boot
  // =====================================================================
  P.vol = recVol(P.h, P.layout); $('vol').value = P.vol;
  loadLocal();
  updatePredict(); resetSim(); setState('IDLE', false); updateStateBadge(); drawEffects();
  ev('info', '시스템 시작 · 자가진단 통과 · K1 투입 · 대기');
  requestAnimationFrame(tick);
  // test hook (headless verification)
  window.__sim = { get S() { return S; }, th, F, P, get st() { return st; }, get alarms() { return alarms; }, get records() { return records; }, get syringe() { return syringe; } };
})();

