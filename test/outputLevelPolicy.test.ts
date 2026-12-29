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
  const deltaPartial = computeMixDelta(baseTracks, pianoDownOnly, statsLoudness.trackStats, statsLoudness.truePeakDbtp)!;
  assert.ok(deltaPartial.avgDeltaDb < -2.5, `promedio bajó ~−3 dB (${deltaPartial.avgDeltaDb})`);
  assert.ok(Math.abs(deltaPartial.peakDeltaDb) < 0.15, `pico sigue en Batería (~0 dB, obtuve ${deltaPartial.peakDeltaDb})`);
  const adjPartial = computeLiveAdjustedLevel({ tracks: pianoDownOnly, loudness: statsLoudness }, baseTracks, strongPreset);
  // Con techo −1 dB y pico real aún en −2 dB, solo puede subir +1 dB (coincide con Rust al parar).
  assert.ok(Math.abs(adjPartial.autoGainDb - 1.0) < 0.15, `esperaba tope de techo +1,0 dB, obtuve ${adjPartial.autoGainDb}`);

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

  // 17. Caso real de 12 pistas: bajar 11 de golpe en vivo libera pico RSS y sube AL INSTANTE (sin quedarse en 0 dB hasta Stop).
  {
    const twelveTracks = [
      { id: 'drums', name: 'Batería', role: 'drums', bus: 'main', gain: 1.0, pan: 0, muted: false, soloed: false },
      ...Array.from({ length: 11 }, (_, i) => ({
        id: `inst-${i}`,
        name: `Guitarra ${i + 1}`,
        role: 'guitar',
        bus: 'main',
        gain: 1.0,
        pan: 0,
        muted: false,
        soloed: false,
      })),
    ] as unknown as SongProject['tracks'];
    const v5Stats: Record<string, { rmsPower: number; peak: number; baseGain: number; baseActive: boolean }> = {
      drums: { rmsPower: 0.008, peak: 0.50, baseGain: 1.0, baseActive: true },
    };
    for (let i = 0; i < 11; i++) {
      v5Stats[`inst-${i}`] = { rmsPower: 0.004, peak: 0.25, baseGain: 1.0, baseActive: true };
    }
    const song12 = {
      tracks: twelveTracks,
      loudness: {
        integratedLufs: -14.0,
        truePeakDbtp: -0.4,
        loudnessRangeLu: null,
        samplePeakDbfs: -0.4,
        durationSec: 220,
        tracksMeasured: 12,
        signature: 'v5:48000:abc',
        referenceVersion: 5,
        analyzedAt: 100,
        trackStats: v5Stats,
      },
    };
    // Al bajar las 11 guitarras a −30 dB dejando solo Batería (pico real −6 dB), debe liberar techo y subir ~+5 dB AL INSTANTE.
    const lowered11 = {
      ...song12,
      tracks: twelveTracks.map((t) => (t.id === 'drums' ? t : { ...t, gain: dbToLinear(-30) })),
    };
    const adjLowered = computeSongLevelAdjustment(lowered11, strongPreset);
    assert.equal(adjLowered.status, 'boost', 'debe compensar al instante al bajar 11 de 12 pistas');
    assert.ok(
      adjLowered.autoGainDb >= 4.0 && adjLowered.autoGainDb <= 6.0,
      `esperaba subida inmediata ~+5 dB (Batería sola en −6 dB pico / −22 dB prom.), obtuve ${adjLowered.autoGainDb}`
    );
    // Si las 11 guitarras quedan en 0 (−∞), el pico estimado coincide al bit con Batería (−6,02 dB → +5,02 dB hasta techo −1 dB).
    const onlyDrums = {
      ...song12,
      tracks: twelveTracks.map((t) => (t.id === 'drums' ? t : { ...t, gain: 0 })),
    };
    const adjDrumsOnly = computeSongLevelAdjustment(onlyDrums, strongPreset);
    assert.ok(
      Math.abs(adjDrumsOnly.measuredPeakDb! - linearToDb(0.5)) < 0.05,
      `con 1 sola pista el pico estimado debe coincidir exactamente con Rust (${adjDrumsOnly.measuredPeakDb} vs ${linearToDb(0.5)})`
    );
    assert.ok(
      Math.abs(adjDrumsOnly.autoGainDb - 5.02) < 0.1,
      `con techo −1 dB y pico −6,02 dB debe subir +5,02 dB exactos, obtuve ${adjDrumsOnly.autoGainDb}`
    );
  }

  // 18. Autocontenido v5: sin estado mutable, el cálculo coincide incluso si llega una medida v5 con otros baseGains
  // o si se guardaron faders nuevos antes de terminar el análisis en disco.
  {
    const v5Song = {
      tracks: [
        { id: 't1', name: 'Piano', role: 'keys', bus: 'main', gain: dbToLinear(-12), pan: 0, muted: false, soloed: false },
        { id: 't2', name: 'Bajo', role: 'bass', bus: 'main', gain: dbToLinear(-12), pan: 0, muted: false, soloed: false },
      ] as unknown as SongProject['tracks'],
      loudness: {
        integratedLufs: -14.0,
        truePeakDbtp: -4.0,
        loudnessRangeLu: null,
        samplePeakDbfs: -4.0,
        durationSec: 200,
        tracksMeasured: 2,
        signature: 'v5:48000:xyz',
        referenceVersion: 5,
        analyzedAt: 100,
        trackStats: {
          t1: { rmsPower: 0.01, peak: 0.3, baseGain: 1.0, baseActive: true },
          t2: { rmsPower: 0.01, peak: 0.3, baseGain: 1.0, baseActive: true },
        },
      },
    };
    const adj = computeSongLevelAdjustment(v5Song, strongPreset);
    assert.ok(Math.abs(adj.autoGainDb - 12.0) < 0.15, `esperaba +12 dB instantáneos en v5 sin baseline externo, obtuve ${adj.autoGainDb}`);
  }

  // 19. `applyMixLiftDb` y `restoreMixLiftUndo` en canciones v5 NO duplican el desplazamiento de `loudness`.
  {
    const v5Low = {
      id: 's-v5',
      title: 'Canción v5',
      tracks: [
        { id: 't1', name: 'Piano', role: 'keys', bus: 'main', gain: dbToLinear(-24), pan: 0, muted: false, soloed: false },
        { id: 't2', name: 'Bajo', role: 'bass', bus: 'main', gain: dbToLinear(-27), pan: 0, muted: false, soloed: false },
      ],
      loudness: {
        integratedLufs: -44.0,
        truePeakDbtp: -32.0,
        loudnessRangeLu: null,
        samplePeakDbfs: -32.0,
        durationSec: 200,
        tracksMeasured: 2,
        signature: 'v5:48000:low',
        referenceVersion: 5,
        analyzedAt: 100,
        trackStats: {
          t1: { rmsPower: 0.01, peak: 0.3, baseGain: dbToLinear(-24), baseActive: true },
          t2: { rmsPower: 0.005, peak: 0.25, baseGain: dbToLinear(-27), baseActive: true },
        },
      },
    } as unknown as SongProject;
    const normalPreset = { enabled: true, ...OUTPUT_LEVEL_PRESETS[1] }; // −16 / −3 / +36
    const beforeAdj = computeSongLevelAdjustment(v5Low, normalPreset); // necesita +28 dB
    const sug = suggestMixLift(v5Low, normalPreset)!;
    assert.ok(sug && Math.abs(sug.liftDb - 18.0) < 0.2);
    const undo = captureMixLiftUndo(v5Low, sug.liftDb);
    const lifted = applyMixLiftDb(v5Low, sug.liftDb);
    // En v5 `loudness` no se muta y el ajuste automático baja exactamente en `liftDb` (NO 2× liftDb).
    assert.equal(lifted.loudness!.integratedLufs, -44.0, 'en v5 no se muta integratedLufs');
    const afterAdj = computeSongLevelAdjustment(lifted, normalPreset);
    assert.ok(
      Math.abs(beforeAdj.autoGainDb - afterAdj.autoGainDb - sug.liftDb) < 0.25,
      `autoGain debe bajar exactamente ${sug.liftDb} dB (antes ${beforeAdj.autoGainDb}, después ${afterAdj.autoGainDb})`
    );
    const restored = restoreMixLiftUndo(lifted, undo);
    const restoredAdj = computeSongLevelAdjustment(restored, normalPreset);
    assert.ok(
      Math.abs(restoredAdj.autoGainDb - beforeAdj.autoGainDb) < 0.1,
      `Deshacer restaura el ajuste exacto (${restoredAdj.autoGainDb} vs ${beforeAdj.autoGainDb})`
    );
  }

  // 20. Todas las pistas silenciadas / en −∞ (0 dB limpio) y recuperación al volver a subir faders en vivo.
  {
    const allSilentMeasured = {
      tracks: [
        { id: 't1', name: 'Piano', role: 'keys', bus: 'main', gain: 0, pan: 0, muted: false, soloed: false },
        { id: 't2', name: 'Bajo', role: 'bass', bus: 'main', gain: 0, pan: 0, muted: false, soloed: false },
      ] as unknown as SongProject['tracks'],
      loudness: {
        integratedLufs: null,
        truePeakDbtp: null,
        loudnessRangeLu: null,
        samplePeakDbfs: null,
        durationSec: 0,
        tracksMeasured: 0,
        signature: 'v5:48000:silent',
        referenceVersion: 5,
        analyzedAt: 100,
        trackStats: {
          t1: { rmsPower: 0.001, peak: 0.2, baseGain: 0, baseActive: false },
          t2: { rmsPower: 0.001, peak: 0.2, baseGain: 0, baseActive: false },
        },
      },
    };
    const silentAdj = computeSongLevelAdjustment(allSilentMeasured, strongPreset);
    assert.equal(silentAdj.autoGainDb, 0, 'en silencio total no aplica boost colgado');
    assert.equal(silentAdj.label, 'Sin música');

    // Al volver a subir las pistas a −10 dB en vivo, estima desde trackStats y compensa al instante.
    const raisedFromSilence = {
      ...allSilentMeasured,
      tracks: allSilentMeasured.tracks.map((t) => ({ ...t, gain: dbToLinear(-10) })),
    };
    const recoveredAdj = computeSongLevelAdjustment(raisedFromSilence, strongPreset);
    assert.equal(recoveredAdj.status, 'boost', 'al subir desde silencio total compensa de inmediato');
    assert.ok(recoveredAdj.autoGainDb > 10, `esperaba subida importante al volver desde silencio, obtuve ${recoveredAdj.autoGainDb}`);

    // Bajar todas las pistas de una canción con medida activa también vuelve limpiamente a 0 dB.
    const mutedFromActive = {
      tracks: allSilentMeasured.tracks.map((t) => ({ ...t, gain: 1.0, muted: true })),
      loudness: {
        ...allSilentMeasured.loudness,
        integratedLufs: -26.0,
        truePeakDbtp: -14.0,
        samplePeakDbfs: -14.0,
        tracksMeasured: 2,
        trackStats: {
          t1: { rmsPower: 0.001, peak: 0.2, baseGain: 1.0, baseActive: true },
          t2: { rmsPower: 0.001, peak: 0.2, baseGain: 1.0, baseActive: true },
        },
      },
    };
    const mutedAdj = computeSongLevelAdjustment(mutedFromActive, strongPreset);
    assert.equal(mutedAdj.autoGainDb, 0, 'al mutear todas las pistas de música el boost baja a 0 dB');
    assert.equal(mutedAdj.label, 'Sin música');
  }

  // 21. Hallazgo #16: eliminar la pista dominante invalida la medición base y recalcula al instante.
  {
    const baseLoudness = {
      integratedLufs: -10.0,
      truePeakDbtp: 0.0,
      loudnessRangeLu: null,
      samplePeakDbfs: 0.0,
      durationSec: 200,
      tracksMeasured: 2,
      signature: 'v5:48000:del',
      referenceVersion: 5,
      analyzedAt: 100,
      trackStats: {
        drums: { rmsPower: 0.08, peak: 0.9, baseGain: 1.0, baseActive: true },
        bass: { rmsPower: 0.005, peak: 0.2, baseGain: 1.0, baseActive: true },
      },
    };
    const withBoth = computeSongLevelAdjustment(
      {
        tracks: [
          { id: 'drums', name: 'Batería', role: 'drums', bus: 'main', gain: 1.0, pan: 0, muted: false, soloed: false },
          { id: 'bass', name: 'Bajo', role: 'bass', bus: 'main', gain: 1.0, pan: 0, muted: false, soloed: false },
        ] as unknown as SongProject['tracks'],
        loudness: baseLoudness,
      },
      strongPreset
    );
    const drumsDeleted = computeSongLevelAdjustment(
      {
        tracks: [
          { id: 'bass', name: 'Bajo', role: 'bass', bus: 'main', gain: 1.0, pan: 0, muted: false, soloed: false },
        ] as unknown as SongProject['tracks'],
        loudness: baseLoudness,
      },
      strongPreset
    );
    assert.ok(withBoth.autoGainDb < -3.0, `con batería fuerte recorta (${withBoth.autoGainDb})`);
    assert.ok(drumsDeleted.autoGainDb > withBoth.autoGainDb + 6.0, `al borrar batería recalcula y deja de recortar (${drumsDeleted.autoGainDb} vs ${withBoth.autoGainDb})`);

    // Al borrar la última pista musical (solo queda Click), debe devolver Sin música y 0 dB (no reutilizar −4 dB).
    const onlyClickLeft = computeSongLevelAdjustment(
      {
        tracks: [
          { id: 'c1', name: 'Click', role: 'click', bus: 'cue-click', gain: 1.0, pan: 0, muted: false, soloed: false },
        ] as unknown as SongProject['tracks'],
        loudness: baseLoudness,
      },
      strongPreset
    );
    assert.equal(onlyClickLeft.autoGainDb, 0, 'sin pistas musicales no aplica recorte viejo');
    assert.equal(onlyClickLeft.label, 'Sin música');
  }
}

console.log('outputLevelPolicy: OK (21 casos)');
