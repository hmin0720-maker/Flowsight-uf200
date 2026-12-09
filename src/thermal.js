// ===== Stage thermal plant + PID controller + safety chain =====
// Lumped model fitted to report §5.1 (2-D FD heat model):
//   steady power 23 W @ 90 °C, 51 W @ 150 °C; rise to ±1 °C in ~130 s (90 °C) / ~240 s (150 °C) with 100 W cap.
const THERMAL = (() => {
  const TAMB = 25;
  const CAP = 155;                                   // J/K  (ITO glass 36 + Al frame share)
  const G = (T) => 0.30 + 0.00087 * (T - TAMB);      // W/K  convection + radiation + frame conduction
  const PMAX = 100;                                  // W    heater rating
  const TAU_S = 4;                                   // s    Pt100 lag (20 mm off-centre)
  const TAU_N = 12, PN = 20, GN = 0.25;              // needle cartridge heater
  const DT = 0.1;                                    // s    PID period 10 Hz (report §4.5)
  const LIM = { sw: 160, hw: 170, fuse: 184 };       // 3-stage over-temperature protection (report §4.6)
  const PID0 = { kp: 14, ki: 0.04, kd: 0 };

  function create(Tset = 90, needleSet = 80) {
    return {
      T: TAMB, Ts: TAMB, Tn: TAMB, Tset, needleSet, u: 0, P: 0, integ: 0, prevMeas: TAMB,
      k1: true,            // safety relay K1 (24V_SW)
      fuse: true,          // thermal fuse 184 °C (one-shot)
      enabled: false,      // heater loop commanded on by firmware
      needleOn: false,
      sensorOk: true, meas: TAMB, t: 0,
      faults: { sensorOpen: false, mosfetShort: false, mcuHang: false, comparatorFail: false, needleFail: false },
      trips: [],           // events raised by the safety chain this tick
    };
  }

  // one controller period; returns list of trip events
  function step(s) {
    s.trips = [];
    const f = s.faults;
    // ---- firmware (MCU) ----
    if (!f.mcuHang) {
      // MAX31865 fault bit on open RTD
      s.sensorOk = !f.sensorOpen;
      s.meas = s.sensorOk ? s.Ts + (Math.random() - 0.5) * 0.06 : NaN;
      if (!s.sensorOk && s.enabled) { s.trips.push('SENSOR_FAULT'); s.enabled = false; }
      if (s.sensorOk && s.meas > LIM.sw && s.k1) { s.trips.push('OVERTEMP_SW'); s.enabled = false; s.k1 = false; }
      if (s.enabled && s.sensorOk) {
        const e = s.Tset - s.meas;
        const ff = G(s.Tset) * (s.Tset - TAMB);            // feed-forward: steady holding power
        const d = -(s.meas - s.prevMeas) / DT;             // derivative on measurement
        let u = ff + PID0.kp * e + PID0.ki * s.integ + PID0.kd * d;
        // anti-windup: integrate only when output not saturated (or when it would unwind)
        if ((u < PMAX && u > 0) || (u >= PMAX && e < 0) || (u <= 0 && e > 0)) s.integ += e * DT;
        u = ff + PID0.kp * e + PID0.ki * s.integ + PID0.kd * d;
        s.u = Math.max(0, Math.min(PMAX, u));
      } else if (!s.enabled) { s.u = 0; s.integ = 0; }
      s.prevMeas = s.sensorOk ? s.meas : s.prevMeas;
    } // else: MCU frozen -> u, k1 command and checks stay as they were
    // ---- independent hardware ----
    if (!f.comparatorFail && s.T > LIM.hw && s.k1) { s.trips.push('OVERTEMP_HW'); s.k1 = false; }
    if (s.T > LIM.fuse && s.fuse) { s.trips.push('FUSE_BLOWN'); s.fuse = false; }
    // ---- power stage ----
    const powered = s.k1 && s.fuse;
    s.P = powered ? (f.mosfetShort ? PMAX : s.u) : 0;
    const Pn = powered && s.needleOn && !f.needleFail ? Math.max(0, Math.min(PN, 2 * (s.needleSet - s.Tn) + GN * (s.needleSet - TAMB))) : 0;
    // ---- plant ----
    s.T += DT * (s.P - G(s.T) * (s.T - TAMB)) / CAP;
    s.Ts += DT * (s.T - s.Ts) / TAU_S;
    s.Tn += DT * (Pn - GN * (s.Tn - TAMB)) / (TAU_N * GN);
    s.t += DT;
    return s.trips;
  }

  return { TAMB, CAP, G, PMAX, DT, LIM, create, step, PID: PID0 };
})();
if (typeof module !== 'undefined') module.exports = THERMAL;

