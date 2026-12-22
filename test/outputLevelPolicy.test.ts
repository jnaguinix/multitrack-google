import assert from 'node:assert/strict';
import {
  DEFAULT_OUTPUT_LEVEL_SETTINGS,
  MIX_LIFT_TARGET_PEAK_DB,
  OUTPUT_LEVEL_PRESETS,
  applyMixLiftDb,
  captureMixLiftUndo,
  computeLiveAdjustedLevel,
  computeMixDelta,
  computeMixDeltaDb,
  computeSongLevelAdjustment,
  dbToLinear,
  effectiveMasterGain,
  formatPlainDb,
  formatWindowBadge,
  linearToDb,
  matchOutputLevelPreset,
  restoreMixLiftUndo,
  sanitizeOutputLevelSettings,
  suggestMixLift,
  type OutputLevelSettings,
} from '../src/utils/outputLevelPolicy';
import { dbFromPos, posFromDb } from '../src/utils/faderCurve';
import type { SongProject } from '../src/types/project';

const active: OutputLevelSettings = {
  enabled: true,
  floorDb: -18,
  ceilingDb: -3,
  maxBoostDb: 9,
};

function songWith(avg: number, peak: number, masterGain = 1) {
  return {
    masterGain,
    loudness: {
      integratedLufs: avg,
      truePeakDbtp: peak,
      loudnessRangeLu: 6,
      samplePeakDbfs: peak,
      durationSec: 200,
      tracksMeasured: 8,
      signature: 'test',
      referenceVersion: 1,
      analyzedAt: 1,
    },
  };
}

function assertNoJargon(text: string) {
  for (const banned of ['LUFS', 'lufs', 'dBTP', 'EBU', 'R128']) {
    assert.ok(!text.includes(banned), `Texto no debe incluir "${banned}": ${text}`);
  }
}

// 1. Apagado por defecto: no toca nada
{
  const s = songWith(-24, -10);
  const adj = computeSongLevelAdjustment(s, DEFAULT_OUTPUT_LEVEL_SETTINGS);
  assert.equal(adj.status, 'off');
  assert.equal(adj.autoGainDb, 0);
  assert.equal(adj.autoGainLinear, 1);
  assert.equal(effectiveMasterGain(s, DEFAULT_OUTPUT_LEVEL_SETTINGS), 1);
  assertNoJargon(adj.summary);
  assert.equal(formatWindowBadge(DEFAULT_OUTPUT_LEVEL_SETTINGS), 'Volumen: OFF');
}

// 2. Canción dentro del objetivo (±0,25 dB): 0 dB
{
  const adj = computeSongLevelAdjustment(songWith(-18.1, -6), active);
  assert.equal(adj.status, 'ok');
  assert.equal(adj.autoGainDb, 0);
  assert.equal(adj.label, 'Ya está pareja');
  assertNoJargon(adj.summary);
}

// 2b. Canción más fuerte que el objetivo aunque su pico no supere el techo: baja al objetivo
{
  const adj = computeSongLevelAdjustment(songWith(-12, -4), active);
  assert.equal(adj.status, 'cut');
  assert.ok(Math.abs(adj.autoGainDb - -6) < 0.05, `esperaba -6 dB hasta −18 dB, obtuve ${adj.autoGainDb}`);
  assert.ok(Math.abs(adj.resultDb! - -18) < 0.05);
  assertNoJargon(adj.summary);
}

// 3. Canción suave por debajo del piso: sube hasta el piso sin tocar el techo
{
  const adj = computeSongLevelAdjustment(songWith(-24, -12), active);
  assert.equal(adj.status, 'boost');
  assert.ok(Math.abs(adj.autoGainDb - 6) < 0.01, `esperaba +6 dB, obtuve ${adj.autoGainDb}`);
  assert.equal(adj.limitedByCeiling, false);
  assert.equal(adj.limitedByMaxBoost, false);
  assert.ok(Math.abs(adj.resultDb! - -18) < 0.01);
  assert.ok(Math.abs(adj.resultPeakDb! - -6) < 0.01);
  assertNoJargon(adj.summary);
}

// 4. Canción suave pero con pico alto: limitada por el techo
{
  const adj = computeSongLevelAdjustment(songWith(-22, -4), active);
  assert.equal(adj.status, 'boost');
  assert.ok(Math.abs(adj.autoGainDb - 1) < 0.01, `esperaba +1 dB limitado por techo, obtuve ${adj.autoGainDb}`);
  assert.equal(adj.limitedByCeiling, true);
  assert.ok(Math.abs(adj.resultPeakDb! - -3) < 0.01);
  assertNoJargon(adj.summary);
}

// 5. Canción muy suave: limitada por subida máxima
{
  const adj = computeSongLevelAdjustment(songWith(-32, -20), active);
  assert.equal(adj.status, 'boost');
  assert.ok(Math.abs(adj.autoGainDb - 9) < 0.01, `esperaba tope +9 dB, obtuve ${adj.autoGainDb}`);
  assert.equal(adj.limitedByMaxBoost, true);
  assertNoJargon(adj.summary);
}

// 6. Canción fuerte que supera el objetivo y el techo: baja al más estricto (objetivo −18 dB → −6 dB)
{
  const adj = computeSongLevelAdjustment(songWith(-12, -0.5), active);
  assert.equal(adj.status, 'cut');
  assert.ok(Math.abs(adj.autoGainDb - -6.0) < 0.05, `esperaba -6 dB, obtuve ${adj.autoGainDb}`);
  assert.ok(Math.abs(adj.resultDb! - -18) < 0.05);
  assert.ok(adj.resultPeakDb! <= -3 + 0.05);
  assertNoJargon(adj.summary);
}

// 6b. Canción con volumen medio en objetivo pero pico que supera el techo: baja hasta el techo
{
  const adj = computeSongLevelAdjustment(songWith(-18, -0.5), active);
  assert.equal(adj.status, 'cut');
  assert.ok(Math.abs(adj.autoGainDb - -2.5) < 0.05, `esperaba -2.5 dB, obtuve ${adj.autoGainDb}`);
  assert.equal(adj.limitedByCeiling, true);
  assert.ok(Math.abs(adj.resultPeakDb! - -3) < 0.05);
  assertNoJargon(adj.summary);
}

// 7. Canción sin medir: solo aplica el techo en tiempo real
{
  const adj = computeSongLevelAdjustment({ loudness: undefined }, active);
  assert.equal(adj.status, 'unmeasured');
  assert.equal(adj.autoGainDb, 0);
  assert.equal(adj.label, 'Solo límite');
  assertNoJargon(adj.summary);
}

// 8. Compatible con el fader Master manual (no pelea con él)
{
  const sNormal = songWith(-24, -12, 1.0);
  const sManualHalf = songWith(-24, -12, 0.5);
  const g1 = effectiveMasterGain(sNormal, active);
  const g2 = effectiveMasterGain(sManualHalf, active);
  assert.ok(Math.abs(g2 - g1 * 0.5) < 1e-4, `esperaba la mitad de ganancia manual: ${g2} vs ${g1 / 2}`);
}

// 9. Sanitización mantiene margen de al menos 3 dB entre piso y techo y admite hasta +36 dB
{
  const s = sanitizeOutputLevelSettings({ enabled: true, floorDb: -2, ceilingDb: -3, maxBoostDb: 99 });
  assert.equal(s.ceilingDb, -3);
  assert.equal(s.floorDb, -6);
  assert.equal(s.maxBoostDb, 36);
}

// 10. Formato en español sin siglas y presets con margen de +36 dB
assert.equal(formatPlainDb(-18, { decimals: 0 }), '−18 dB');
assert.equal(formatPlainDb(2.44, { signed: true }), '+2,4 dB');
assert.equal(formatWindowBadge(active), 'Volumen: −18 / −3 dB');
assert.equal(matchOutputLevelPreset({ enabled: true, floorDb: -16, ceilingDb: -3, maxBoostDb: 36 }), 'normal');
assert.equal(formatWindowBadge({ enabled: true, floorDb: -16, ceilingDb: -3, maxBoostDb: 36 }), 'Volumen: Normal');
assert.equal(matchOutputLevelPreset(active), 'custom');
assert.equal(OUTPUT_LEVEL_PRESETS.length, 3);
assertNoJargon(formatWindowBadge(active));

// 11. Caso real «Dios Ha Sido Bueno» (−49,75 dB / pico −35,66 dB): ya no se queda pegada en +9 dB
{
  const quiet = songWith(-49.75, -35.66);
  const soft = computeSongLevelAdjustment(quiet, { enabled: true, ...OUTPUT_LEVEL_PRESETS[0] });
  const normal = computeSongLevelAdjustment(quiet, { enabled: true, ...OUTPUT_LEVEL_PRESETS[1] });
  const strong = computeSongLevelAdjustment(quiet, { enabled: true, ...OUTPUT_LEVEL_PRESETS[2] });
  assert.ok(Math.abs(soft.autoGainDb - 29.66) < 0.05, `Suave esperaba ~+29,7 dB, obtuve ${soft.autoGainDb}`);
  assert.ok(Math.abs(normal.autoGainDb - 32.66) < 0.05, `Normal esperaba ~+32,7 dB, obtuve ${normal.autoGainDb}`);
  assert.ok(Math.abs(strong.autoGainDb - 34.66) < 0.05, `Fuerte esperaba ~+34,7 dB, obtuve ${strong.autoGainDb}`);
  assert.ok(soft.autoGainLinear > 25 && normal.autoGainLinear > 40 && strong.autoGainLinear > 50);
  assert.ok(Math.abs(soft.resultPeakDb! - -6) < 0.05);
  assert.ok(Math.abs(normal.resultPeakDb! - -3) < 0.05);
  assert.ok(Math.abs(strong.resultPeakDb! - -1) < 0.05);
  assertNoJargon(soft.summary);
  assertNoJargon(normal.summary);
  assertNoJargon(strong.summary);
}

// 12. Sugerencia y subida proporcional de mezcla (tope −6 dB, vista previa y deshacer)
{
  const makeSong = (gains: { piano: number; bass: number; muted: number; click: number; guide: number; intTrack: number }) =>
    ({
      id: 's1',
      title: 'Dios Ha Sido Bueno',
      tracks: [
        { id: 't1', name: 'Piano', role: 'keys', bus: 'main', gain: gains.piano, pan: 0, muted: false, soloed: false },
        { id: 't2', name: 'Bajo', role: 'bass', bus: 'main', gain: gains.bass, pan: 0, muted: false, soloed: false },
        { id: 't3', name: 'Voz', role: 'vocals', bus: 'main', gain: gains.muted, pan: 0, muted: true, soloed: false },
        { id: 't4', name: 'Click', role: 'click', bus: 'cue', gain: gains.click, pan: 0, muted: false, soloed: false },
        { id: 't5', name: 'Guía', role: 'guide', bus: 'cue', gain: gains.guide, pan: 0, muted: false, soloed: false },
        { id: 't6', name: 'Guitarra', role: 'guitar', bus: 'main', gain: gains.intTrack, pan: 0, muted: false, soloed: false, monitorOnly: true },
      ],
      loudness: {
        integratedLufs: -49.75,
        truePeakDbtp: -35.66,
        loudnessRangeLu: 6,
        samplePeakDbfs: -35.66,
        durationSec: 240,
        tracksMeasured: 2,
        signature: 'sig-1',
        referenceVersion: 2,
        analyzedAt: 1,
      },
    }) as unknown as SongProject;

  const normalPreset = { enabled: true, ...OUTPUT_LEVEL_PRESETS[1] };
  const lowMix = makeSong({
    piano: dbToLinear(-24),
    bass: dbToLinear(-27),
    muted: 0.5,
    click: 0.8,
    guide: 0.7,
    intTrack: 0.6,
  });
  const suggestion = suggestMixLift(lowMix, normalPreset);
  assert.ok(suggestion, 'debe sugerir subir mezcla cuando los faders están en −24/−27 dB');
  assert.equal(suggestion.targetPeakDb, MIX_LIFT_TARGET_PEAK_DB);
  assert.ok(Math.abs(suggestion.liftDb - 18.0) < 0.2, `esperaba ~+18 dB (tope −6 dB), obtuve ${suggestion.liftDb}`);
  assert.equal(suggestion.preview.length, 2);
  assert.equal(suggestion.preview[0].name, 'Piano');
  assert.ok(Math.abs(suggestion.preview[0].afterDb - -6.0) < 0.2);
  assert.ok(Math.abs(suggestion.preview[1].afterDb - -9.0) < 0.2);

  const undo = captureMixLiftUndo(lowMix, suggestion.liftDb);
  const lifted = applyMixLiftDb(lowMix, suggestion.liftDb);
  // Piano (más alto) queda en −6,0 dB; Bajo conserva la diferencia exacta de 3 dB (−9,0 dB).
  assert.ok(Math.abs(linearToDb(lifted.tracks[0].gain) - -6.0) < 0.05, `Piano esperaba −6 dB, obtuve ${linearToDb(lifted.tracks[0].gain)}`);
  assert.ok(Math.abs(linearToDb(lifted.tracks[1].gain) - linearToDb(lifted.tracks[0].gain) - -3.0) < 0.05, 'balance exacto conservado');
  // Muted, Click, Guía e Int. intactos.
  assert.equal(lifted.tracks[2].gain, 0.5);
  assert.equal(lifted.tracks[3].gain, 0.8);
  assert.equal(lifted.tracks[4].gain, 0.7);
  assert.equal(lifted.tracks[5].gain, 0.6);
  // Medida optimista desplazada (+18 dB) para evitar salto de volumen; signature intacta para reconfirmación Rust.
  assert.ok(Math.abs(lifted.loudness!.integratedLufs! - (-49.75 + suggestion.liftDb)) < 0.05);
  assert.equal(lifted.loudness!.signature, 'sig-1');
  // Tras subir los faders a −6 dB, ya no sugiere subir más.
  assert.equal(suggestMixLift(lifted, normalPreset), null);
  // Deshacer restaura exactamente las ganancias y la medida previas.
  const restored = restoreMixLiftUndo(lifted, undo);
  assert.equal(restored.tracks[0].gain, lowMix.tracks[0].gain);
  assert.equal(restored.tracks[1].gain, lowMix.tracks[1].gain);
  assert.equal(restored.loudness!.integratedLufs, -49.75);
  // Si ya están cerca de 0 dB o −6 dB (stems suaves de origen), NO sugiere tocar faders.
  const quietRawStems = makeSong({
    piano: dbToLinear(-6),
    bass: dbToLinear(-9),
    muted: 0.5,
    click: 0.8,
    guide: 0.7,
    intTrack: 0.6,
  });
  assert.equal(suggestMixLift(quietRawStems, normalPreset), null);
}

// 13. Curva de fader estilo consola (−40..+10 dB)
{
  assert.equal(posFromDb(-Infinity), 0);
  assert.ok(Math.abs(posFromDb(-40) - 0.04) < 1e-6);
  assert.ok(Math.abs(posFromDb(-15) - 0.4) < 1e-6);
  assert.ok(Math.abs(posFromDb(-10) - 0.5) < 1e-6);
  assert.ok(Math.abs(posFromDb(0) - 0.75) < 1e-6);
  assert.ok(Math.abs(posFromDb(10) - 1.0) < 1e-6);
  assert.equal(dbFromPos(0.03), -Infinity);
  for (const db of [-40, -25, -20, -15, -12, -10, -6, -3, 0, 3, 6, 10]) {
    assert.ok(Math.abs(dbFromPos(posFromDb(db)) - db) < 1e-4, `ida y vuelta falló en ${db} dB`);
  }
}

// 14. Compensación inmediata bidireccional (subir Y bajar faders en vivo sin parar ni perder matices)
{
  const baseTracks = [
    { id: 't1', name: 'Piano', role: 'keys', bus: 'main', gain: 1.0, pan: 0, muted: false, soloed: false, peaks: [0.4, 0.5] },
    { id: 't2', name: 'Bajo', role: 'bass', bus: 'main', gain: 1.0, pan: 0, muted: false, soloed: false, peaks: [0.4, 0.5] },
    { id: 'c1', name: 'Click', role: 'click', bus: 'cue', gain: 1.0, pan: 0, muted: false, soloed: false, peaks: [0.8] },
  ] as unknown as SongProject['tracks'];
  const baseLoudness = {
    integratedLufs: -16,
    truePeakDbtp: -4,
    loudnessRangeLu: 6,
    samplePeakDbfs: -4,
    durationSec: 200,
    tracksMeasured: 2,
    signature: 'sig-live',
    referenceVersion: 2,
    analyzedAt: 1,
  };
  const strongPreset = { enabled: true, ...OUTPUT_LEVEL_PRESETS[2] }; // Fuerte: objetivo −14 dB, techo −1 dB

  // En base (−16 / −4): sube +2,0 dB hasta −14 dB.
  const atBase = computeLiveAdjustedLevel({ tracks: baseTracks, loudness: baseLoudness }, baseTracks, strongPreset);
  assert.ok(Math.abs(atBase.autoGainDb - 2.0) < 0.05);

  // Bajar TODOS los faders −20 dB de golpe en vivo: compensa al instante a +22,0 dB (sin parar).
  const allDown = baseTracks.map((t) => (t.role === 'click' ? t : { ...t, gain: dbToLinear(-20) }));
  const deltaDown = computeMixDeltaDb(baseTracks, allDown);
  assert.ok(deltaDown !== null && Math.abs(deltaDown - -20) < 0.05);
  const adjDown = computeLiveAdjustedLevel({ tracks: allDown, loudness: baseLoudness }, baseTracks, strongPreset);
  assert.ok(Math.abs(adjDown.autoGainDb - 22.0) < 0.1, `esperaba +22 dB al bajar −20 dB, obtuve ${adjDown.autoGainDb}`);

  // Subir TODOS los faders +10 dB de golpe en vivo: recorta al instante a −8,0 dB (respeta objetivo y techo).
  const allUp = baseTracks.map((t) => (t.role === 'click' ? t : { ...t, gain: dbToLinear(10) }));
  const adjUp = computeLiveAdjustedLevel({ tracks: allUp, loudness: baseLoudness }, baseTracks, strongPreset);
  assert.ok(Math.abs(adjUp.autoGainDb - -8.0) < 0.1, `esperaba −8 dB al subir +10 dB, obtuve ${adjUp.autoGainDb}`);

  // Mover Click NO cambia la compensación de música.
  const clickUp = baseTracks.map((t) => (t.id === 'c1' ? { ...t, gain: 2.0 } : t));
  assert.equal(computeMixDeltaDb(baseTracks, clickUp), 0);

  // Mutear todas las pistas de música: delta null (silencio sigue siendo silencio).
  const allMuted = baseTracks.map((t) => (t.role === 'click' ? t : { ...t, muted: true }));
  assert.equal(computeMixDeltaDb(baseTracks, allMuted), null);

  // 15. Con `trackStats` (v3): si bajas Piano pero Batería (pico dominante) sigue arriba,
  // `peakDeltaDb` se queda en 0 dB y NO inventa un margen falso que cambie al parar.
  const statsLoudness = {
    ...baseLoudness,
    integratedLufs: -18,
    truePeakDbtp: -2,
    samplePeakDbfs: -2,
    referenceVersion: 3,
    trackStats: {
      t1: { rmsPower: 0.05, peak: 0.25 }, // Piano: aporta mitad de energía pero pico bajo
      t2: { rmsPower: 0.05, peak: 0.80 }, // Batería: marca el pico real (−2 dB)
    },
  };
  const pianoDownOnly = baseTracks.map((t) => (t.id === 't1' ? { ...t, gain: dbToLinear(-20) } : t));
  const deltaPartial = computeMixDelta(baseTracks, pianoDownOnly, statsLoudness.trackStats)!;
  assert.ok(deltaPartial.avgDeltaDb < -2.5, `promedio bajó ~−3 dB (${deltaPartial.avgDeltaDb})`);
  assert.ok(Math.abs(deltaPartial.peakDeltaDb) < 0.05, `pico sigue en Batería (0 dB, obtuve ${deltaPartial.peakDeltaDb})`);
  const adjPartial = computeLiveAdjustedLevel({ tracks: pianoDownOnly, loudness: statsLoudness }, baseTracks, strongPreset);
  // Con techo −1 dB y pico real aún en −2 dB, solo puede subir +1 dB (coincide con Rust al parar).
  assert.ok(Math.abs(adjPartial.autoGainDb - 1.0) < 0.1, `esperaba tope de techo +1,0 dB, obtuve ${adjPartial.autoGainDb}`);

  // 16. Pista nueva o previamente en −∞ sin entrada en `trackStats`: usa mediana en la misma escala (sin salto de +23 dB).
  const baseWithZero = [
    ...baseTracks,
    { id: 't3', name: 'Órgano', role: 'organ', bus: 'main', gain: 0, pan: 0, muted: false, soloed: false, peaks: [0.5, 0.5] },
  ] as unknown as SongProject['tracks'];
  const smallStats = {
    t1: { rmsPower: 0.0005, peak: 0.2 },
    t2: { rmsPower: 0.0005, peak: 0.2 },
  };
  const organUp = baseWithZero.map((t) => (t.id === 't3' ? { ...t, gain: 1.0 } : t));
  const deltaOrgan = computeMixDelta(baseWithZero, organUp, smallStats)!;
  // Con 3 pistas iguales en lugar de 2, la potencia sube 10*log10(3/2) ≈ +1,76 dB (NO +23 dB).
  assert.ok(Math.abs(deltaOrgan.avgDeltaDb - 1.76) < 0.2, `esperaba ~+1,8 dB al activar una 3ª pista, obtuve ${deltaOrgan.avgDeltaDb}`);
}

console.log('outputLevelPolicy: OK (16 casos)');
