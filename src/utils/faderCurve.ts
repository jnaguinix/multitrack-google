/**
 * Curva de fader estilo consola (rango −40 a +10 dB).
 *
 * Reparte los dB con más precisión cerca de 0 dB (como una consola física) y una
 * pendiente más rápida en la parte baja:
 * - Arriba (100 %)  → +10 dB
 * - 75 % de altura  →   0 dB
 * - Mitad (50 %)    → −10 dB
 * - 40 % de altura  → −15 dB
 * - 4 % (tope bajo) → −40 dB
 * - Por debajo      → −∞ (silencio)
 *
 * Solo afecta a cómo se dibuja y arrastra el fader; los valores `gain` guardados no cambian.
 */

export const FADER_MIN_DB = -40;
export const FADER_MAX_DB = 10;
export const FADER_MUTE_TRAVEL = 0.04;
export const FADER_GAIN_TICKS = [FADER_MAX_DB, 0, -10, -20, FADER_MIN_DB] as const;

/** Puntos de anclaje `[dB, posición 0..1]`, estrictamente crecientes. */
export const FADER_CURVE: readonly (readonly [number, number])[] = [
  [FADER_MIN_DB, FADER_MUTE_TRAVEL],
  [-15, 0.4],
  [-10, 0.5],
  [0, 0.75],
  [FADER_MAX_DB, 1.0],
];

export function posFromDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  if (db <= FADER_CURVE[0][0]) return FADER_CURVE[0][1];
  const last = FADER_CURVE[FADER_CURVE.length - 1];
  if (db >= last[0]) return last[1];
  for (let i = 0; i < FADER_CURVE.length - 1; i++) {
    const [db0, p0] = FADER_CURVE[i];
    const [db1, p1] = FADER_CURVE[i + 1];
    if (db >= db0 && db <= db1) {
      return p0 + ((db - db0) / (db1 - db0)) * (p1 - p0);
    }
  }
  return last[1];
}

export function dbFromPos(pos: number): number {
  if (!Number.isFinite(pos) || pos < FADER_MUTE_TRAVEL) return -Infinity;
  const last = FADER_CURVE[FADER_CURVE.length - 1];
  if (pos >= last[1]) return last[0];
  for (let i = 0; i < FADER_CURVE.length - 1; i++) {
    const [db0, p0] = FADER_CURVE[i];
    const [db1, p1] = FADER_CURVE[i + 1];
    if (pos >= p0 && pos <= p1) {
      return db0 + ((pos - p0) / (p1 - p0)) * (db1 - db0);
    }
  }
  return last[0];
}
