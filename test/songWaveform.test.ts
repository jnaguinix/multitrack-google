// Pruebas de la onda continua y orgánica (cálculo con referencia fija y dibujo coloreado por sección).
import { drawSectionWaveBars, getSongWaveformPeaks } from '../src/utils/songWaveform';
import type { SongProject } from '../src/types/project';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

interface FillRecord {
  color: string;
  clippedRect: { x: number; y: number; w: number; h: number } | null;
  points: Array<{ x: number; y: number }>;
}

/** Contexto falso que anota cada polígono relleno y su región de recorte (`clip`). */
function fakeContext() {
  const fills: FillRecord[] = [];
  let currentPath: Array<{ x: number; y: number }> = [];
  let lastRect: { x: number; y: number; w: number; h: number } | null = null;
  const clipStack: Array<{ x: number; y: number; w: number; h: number } | null> = [];
  let activeClip: { x: number; y: number; w: number; h: number } | null = null;

  const ctx = {
    fillStyle: '',
    globalAlpha: 0,
    save() {
      clipStack.push(activeClip);
    },
    restore() {
      activeClip = clipStack.pop() ?? null;
    },
    beginPath() {
      currentPath = [];
      lastRect = null;
    },
    moveTo(x: number, y: number) {
      currentPath.push({ x, y });
    },
    lineTo(x: number, y: number) {
      currentPath.push({ x, y });
    },
    closePath() {},
    rect(x: number, y: number, w: number, h: number) {
      lastRect = { x, y, w, h };
    },
    clip() {
      activeClip = lastRect;
    },
    fill() {
      fills.push({ color: ctx.fillStyle, clippedRect: activeClip, points: currentPath.slice() });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fills };
}

const sections = [
  { startTimeSec: 0, endTimeSec: 5, color: '#ff0000' },
  { startTimeSec: 5, endTimeSec: 10, color: '#0000ff' },
];

// ---- 1. Polígono continuo simétrico relleno, coloreado por sección con `clip` sin costuras
{
  const { ctx, fills } = fakeContext();
  drawSectionWaveBars(ctx, { width: 30, height: 100, peaks: Array(10).fill(0.5), sections, totalDurationSec: 10, top: 10, bottom: 90 });
  assert(fills.length === 3, `1 relleno base + 2 secciones con clip: ${fills.length}`);
  assert(fills[0].clippedRect === null && fills[0].color === '#F5F5F3', 'primera pasada con color de respaldo');
  assert(fills[1].color === '#ff0000' && fills[1].clippedRect?.x === 0 && fills[1].clippedRect?.w === 15, 'primera mitad recortada en rojo');
  assert(fills[2].color === '#0000ff' && fills[2].clippedRect?.x === 15 && fills[2].clippedRect?.w === 15, 'segunda mitad recortada en azul');
  const pts = fills[0].points;
  assert(pts.length === 20, `10 puntos arriba + 10 puntos abajo = 20 vértices (${pts.length})`);
  // Simetría alrededor del eje central (50).
  assert(pts.slice(0, 10).every((p) => p.y < 50) && pts.slice(10).every((p) => p.y > 50), 'silueta simétrica sobre el eje central');
}

// ---- 2. Escala fija por defecto (NO re-normaliza cuando baja el volumen)
{
  const { ctx, fills } = fakeContext();
  drawSectionWaveBars(ctx, { width: 12, height: 100, peaks: [0.25, 0.25, 0.25, 0.25], sections: [], totalDurationSec: 10, top: 10, bottom: 90 });
  const topY = fills[0].points[0].y;
  const bottomY = fills[0].points[fills[0].points.length - 1].y;
  // Con halfMax = 40 y pico = 0.25, debe medir 10 px por lado (y = 40..60), NO 10..90.
  assert(Math.abs(topY - 40) < 1e-6 && Math.abs(bottomY - 60) < 1e-6, `debe respetar amplitud real 0.25 (40..60), obtuve ${topY}..${bottomY}`);
}

// ---- 3. En silencio queda un hilo fino continuo (1,2 px por lado)
{
  const { ctx, fills } = fakeContext();
  drawSectionWaveBars(ctx, { width: 12, height: 100, peaks: [0, 0, 0, 0], sections: [], totalDurationSec: 10, top: 10, bottom: 90 });
  const topY = fills[0].points[0].y;
  const bottomY = fills[0].points[fills[0].points.length - 1].y;
  assert(Math.abs(bottomY - topY - 2.4) < 1e-6, `el silencio deja un hilo continuo de 2,4 px (${bottomY - topY})`);
}

// ---- 4. `preserveScale: false` normaliza al pico más alto si se pide explícitamente
{
  const { ctx, fills } = fakeContext();
  drawSectionWaveBars(ctx, {
    width: 12,
    height: 100,
    peaks: [0.1, 0.2, 0.4, 0.2],
    sections: [],
    totalDurationSec: 10,
    top: 10,
    bottom: 90,
    preserveScale: false,
  });
  const minY = Math.min(...fills[0].points.map((p) => p.y));
  const maxY = Math.max(...fills[0].points.map((p) => p.y));
  assert(Math.abs(minY - 10) < 1e-6 && Math.abs(maxY - 90) < 1e-6, `con preserveScale=false llena 10..90 (${minY}..${maxY})`);
}

// ---- 5. Casos límite: no dibuja ni falla
{
  for (const o of [
    { width: 0, height: 100, peaks: [1], totalDurationSec: 10 },
    { width: 100, height: 0, peaks: [1], totalDurationSec: 10 },
    { width: 100, height: 100, peaks: [], totalDurationSec: 10 },
    { width: 100, height: 100, peaks: [1], totalDurationSec: 0 },
  ]) {
    const { ctx, fills } = fakeContext();
    drawSectionWaveBars(ctx, { ...o, sections, top: 0, bottom: 100 });
    assert(fills.length === 0, `sin tamaño, picos o duración no se dibuja nada: ${JSON.stringify(o)}`);
  }
}

// ---- 6. `getSongWaveformPeaks`: referencia fija (mutear/bajar nunca «ancha» las demás pistas; silencio total = 0)
{
  const makeSong = (overrides: Array<{ gain?: number; muted?: boolean; soloed?: boolean; monitorOnly?: boolean; role?: string; name?: string }>) =>
    ({
      id: 'w1',
      title: 'Onda',
      durationSec: 10,
      tracks: [
        { id: 't1', name: 'Batería', role: 'drums', bus: 'main', gain: 1, pan: 0, muted: false, soloed: false, peaks: Array(20).fill(0.8), durationSec: 10, ...overrides[0] },
        { id: 't2', name: 'Pad', role: 'synth', bus: 'main', gain: 1, pan: 0, muted: false, soloed: false, peaks: Array(20).fill(0.4), durationSec: 10, ...overrides[1] },
        { id: 'c1', name: 'Click', role: 'custom', bus: 'cue-click', gain: 1, pan: 0, muted: false, soloed: false, peaks: Array(20).fill(1.0), durationSec: 10, ...overrides[2] },
      ],
    }) as unknown as SongProject;

  const full = getSongWaveformPeaks(makeSong([{}, {}, {}]), 10);
  const drumsMuted = getSongWaveformPeaks(makeSong([{ muted: true }, {}, {}]), 10);
  const padOnlyInt = getSongWaveformPeaks(makeSong([{ muted: true }, { monitorOnly: true }, {}]), 10);
  const halfVol = getSongWaveformPeaks(makeSong([{ gain: 0.5 }, { gain: 0.5 }, {}]), 10);
  const allMuted = getSongWaveformPeaks(makeSong([{ muted: true }, { muted: true }, {}]), 10);

  assert(Math.abs(full[5] - 1.0) < 1e-6, `todas activas en 0 dB llenan 1.0 (${full[5]})`);
  assert(drumsMuted[5] < full[5] * 0.55, `al mutear Batería la onda baja de verdad (${drumsMuted[5]} vs ${full[5]})`);
  assert(Math.abs(halfVol[5] - 0.5) < 1e-6, `bajar todas a mitad deja la onda en 0.5 exacto (${halfVol[5]})`);
  assert(allMuted[5] === 0, `mutear toda la música deja silencio real 0 (no vuelve a mostrar todo): ${allMuted[5]}`);
  assert(padOnlyInt[5] === 0, `enviar la única pista viva a Int. la saca de la onda de sala: ${padOnlyInt[5]}`);

  // ---- 7. Faders por encima de 0 dB (p. ej. +10 dB): no recortan plano; conservan contraste orgánico dentro del marco
  const boosted = getSongWaveformPeaks(
    {
      id: 'w2',
      title: 'Impulso',
      durationSec: 10,
      tracks: [
        {
          id: 'v1',
          name: 'Voz',
          role: 'vocals',
          bus: 'main',
          gain: 3.16,
          pan: 0,
          muted: false,
          soloed: false,
          peaks: [0.2, 0.2, 0.2, 0.5, 0.5, 0.5, 1.0, 1.0, 1.0, 0.5],
          durationSec: 10,
        },
      ],
    } as unknown as SongProject,
    10
  );
  const boostedMax = Math.max(...boosted);
  assert(boostedMax > 2.5, `con fader en +10 dB no debe achatarse a 1.0 (max=${boostedMax})`);

  const { ctx: boostCtx, fills: boostFills } = fakeContext();
  drawSectionWaveBars(boostCtx, { width: 30, height: 100, peaks: boosted, sections: [], totalDurationSec: 10, top: 10, bottom: 90 });
  const upperYs = boostFills[0].points.slice(0, 10).map((p) => p.y);
  const minUpper = Math.min(...upperYs);
  const midUpper = upperYs[4]; // pico 0.5 frente a pico 1.0
  assert(Math.abs(minUpper - 10) < 1e-6, `el pico más alto queda en el borde superior sin salir (minY=${minUpper})`);
  assert(midUpper > 25 && midUpper < 35, `el pico medio conserva su altura relativa sin achatarse (midY=${midUpper})`);
}

console.log('songWaveform: OK');
