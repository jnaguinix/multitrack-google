import assert from 'node:assert/strict';
import {
  DEFAULT_OUTPUT_LEVEL_SETTINGS,
  OUTPUT_LEVEL_PRESETS,
  computeSongLevelAdjustment,
  effectiveMasterGain,
  formatPlainDb,
  formatWindowBadge,
  matchOutputLevelPreset,
  sanitizeOutputLevelSettings,
  type OutputLevelSettings,
} from '../src/utils/outputLevelPolicy';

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

// 9. Sanitización mantiene margen de al menos 3 dB entre piso y techo
{
  const s = sanitizeOutputLevelSettings({ enabled: true, floorDb: -2, ceilingDb: -3, maxBoostDb: 99 });
  assert.equal(s.ceilingDb, -3);
  assert.equal(s.floorDb, -6);
  assert.equal(s.maxBoostDb, 12);
}

// 10. Formato en español sin siglas
assert.equal(formatPlainDb(-18, { decimals: 0 }), '−18 dB');
assert.equal(formatPlainDb(2.44, { signed: true }), '+2,4 dB');
assert.equal(formatWindowBadge(active), 'Volumen: −18 / −3 dB');
assert.equal(matchOutputLevelPreset({ enabled: true, floorDb: -16, ceilingDb: -3, maxBoostDb: 9 }), 'normal');
assert.equal(formatWindowBadge({ enabled: true, floorDb: -16, ceilingDb: -3, maxBoostDb: 9 }), 'Volumen: Normal');
assert.equal(matchOutputLevelPreset(active), 'custom');
assert.equal(OUTPUT_LEVEL_PRESETS.length, 3);
assertNoJargon(formatWindowBadge(active));

console.log('outputLevelPolicy: OK (10 casos)');
