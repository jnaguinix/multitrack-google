import assert from 'node:assert/strict';
import {
  DEFAULT_OUTPUT_LEVEL_SETTINGS,
  OUTPUT_LEVEL_PRESETS,
  applyMixLiftDb,
  computeSongLevelAdjustment,
  dbToLinear,
  effectiveMasterGain,
  formatPlainDb,
  formatWindowBadge,
  matchOutputLevelPreset,
  sanitizeOutputLevelSettings,
  suggestMixLift,
  type OutputLevelSettings,
} from '../src/utils/outputLevelPolicy';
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

// 2. Canción dentro de rango: 0 dB
{
  const adj = computeSongLevelAdjustment(songWith(-15, -5), active);
  assert.equal(adj.status, 'ok');
  assert.equal(adj.autoGainDb, 0);
  assert.equal(adj.label, 'Ya está pareja');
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

// 6. Canción fuerte que supera el techo: baja hasta el techo
{
  const adj = computeSongLevelAdjustment(songWith(-12, -0.5), active);
  assert.equal(adj.status, 'cut');
  assert.ok(Math.abs(adj.autoGainDb - -2.5) < 0.01, `esperaba -2.5 dB, obtuve ${adj.autoGainDb}`);
  assert.equal(adj.limitedByCeiling, true);
  assert.ok(Math.abs(adj.resultPeakDb! - -3) < 0.01);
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

// 12. Sugerencia y subida proporcional de mezcla cuando los faders están bajos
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
  assert.ok(Math.abs(suggestion.liftDb - 24.0) < 0.2, `esperaba ~+24 dB, obtuve ${suggestion.liftDb}`);

  const lifted = applyMixLiftDb(lowMix, suggestion.liftDb);
  // Piano (más alto) llega a 0 dB; Bajo conserva la diferencia exacta de 3 dB.
  assert.ok(Math.abs(lifted.tracks[0].gain - 1.0) < 0.01, `Piano esperaba ~1.0, obtuve ${lifted.tracks[0].gain}`);
  assert.ok(Math.abs(lifted.tracks[1].gain / lifted.tracks[0].gain - dbToLinear(-3)) < 0.01, 'balance exacto conservado');
  // Muted, Click, Guía e Int. intactos.
  assert.equal(lifted.tracks[2].gain, 0.5);
  assert.equal(lifted.tracks[3].gain, 0.8);
  assert.equal(lifted.tracks[4].gain, 0.7);
  assert.equal(lifted.tracks[5].gain, 0.6);
  // Medida optimista desplazada (+24 dB) para evitar salto de volumen; signature intacta para reconfirmación Rust.
  assert.ok(Math.abs(lifted.loudness!.integratedLufs! - (-49.75 + suggestion.liftDb)) < 0.05);
  assert.equal(lifted.loudness!.signature, 'sig-1');
  // Tras subir los faders a 0 dB, ya no sugiere subir mezcla.
  assert.equal(suggestMixLift(lifted, normalPreset), null);
  // Si ya están cerca de 0 dB desde el principio (stems suaves de origen), NO sugiere tocar faders.
  const quietRawStems = makeSong({
    piano: 1.0,
    bass: 0.7,
    muted: 0.5,
    click: 0.8,
    guide: 0.7,
    intTrack: 0.6,
  });
  assert.equal(suggestMixLift(quietRawStems, normalPreset), null);
}

console.log('outputLevelPolicy: OK (12 casos)');
