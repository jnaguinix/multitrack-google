// Pruebas de la lógica pura de la página de monitoreo de salidas físicas («Salidas»).
import {
  dbToMeterPercent,
  formatDbReadout,
  linearToDb,
  sourcesForOutputBlock,
} from '../src/utils/outputMonitor';
import type { OutputBlock } from '../desktop/frontend/routingModel';
import type { SongProject } from '../src/types/project';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

// Conversión lineal → dB y porcentaje visual
assert(linearToDb(0) === -Infinity, '0 lineal es -∞ dB');
assert(Math.abs(linearToDb(1)) < 1e-6, '1.0 lineal es 0 dBFS');
assert(Math.abs(linearToDb(0.5) - -6.0206) < 0.05, '0.5 lineal ≈ -6 dB');
assert(dbToMeterPercent(-Infinity) === 0, '-∞ → 0%');
assert(dbToMeterPercent(-48) === 0, '-48 dB → 0%');
assert(dbToMeterPercent(-24) === 50, '-24 dB → 50%');
assert(dbToMeterPercent(0) === 100, '0 dB → 100%');
assert(formatDbReadout(0) === '-∞', 'lectura de silencio');
assert(formatDbReadout(1) === '0.0', 'lectura de 0 dBFS');
assert(formatDbReadout(1.25).startsWith('+'), 'por encima de 0 dBFS muestra signo +');

// Asignación de fuentes por bloque UMC404HD (Estéreo 1-2, Mono 3, Mono 4)
const blocks: OutputBlock[] = [
  { channels: [0, 1], items: ['piano', 'restoMusica'] },
  { channels: [2], items: ['bajo', 'bateria'] },
  { channels: [3], items: ['click', 'guia', 'monitor'] },
];

const project = {
  id: 'song-1',
  title: 'Sublime Gracia',
  artist: 'Demo',
  bpm: 72,
  beatsPerBar: 4,
  beatUnit: 4,
  keySignature: 'G',
  durationSec: 200,
  clickEnabled: true,
  sections: [],
  tracks: [
    { id: 't-piano', name: 'Piano', role: 'keys', color: '#0891B2', gain: 1, pan: 0, muted: false, soloed: false, monitor: true, bus: 'main', peaks: [] },
    { id: 't-organo', name: 'Órgano', role: 'keys', color: '#0E7490', gain: 1, pan: 0, muted: false, soloed: false, bus: 'main', peaks: [] },
    { id: 't-bajo', name: 'Bajo', role: 'bass', color: '#DC2626', gain: 1, pan: 0, muted: false, soloed: false, monitorOnly: true, bus: 'main', peaks: [] },
    { id: 't-bat', name: 'Batería', role: 'drums', color: '#D97706', gain: 1, pan: 0, muted: true, soloed: false, bus: 'main', peaks: [] },
    { id: 't-click', name: 'Click', role: 'click', color: '#0891B2', gain: 1, pan: 0, muted: false, soloed: false, bus: 'cue-click', peaks: [] },
  ],
  updatedAt: 0,
} as unknown as SongProject;

const out12 = sourcesForOutputBlock(blocks[0], blocks, project);
assert(out12.map((s) => s.label).join(',') === 'Piano,Órgano', `Salida 1–2 recibe Piano y Órgano (RestoMusica): ${out12.map((s) => s.label)}`);

const out3 = sourcesForOutputBlock(blocks[1], blocks, project);
assert(out3.length === 1 && out3[0].label === 'Batería' && out3[0].muted === true,
  'Salida 3 excluye Bajo (está en Int.) y marca Batería como silenciada');

const out4 = sourcesForOutputBlock(blocks[2], blocks, project);
assert(out4.some((s) => s.label === 'Click'), 'Salida 4 incluye pista Click');
assert(out4.some((s) => s.label === 'Piano' && s.badge === 'Aur.'), 'Salida 4 muestra Piano con insignia Aur.');
assert(out4.some((s) => s.label === 'Bajo' && s.badge === 'Int.'), 'Salida 4 muestra Bajo con insignia Int.');
assert(out4.some((s) => s.label === 'Metrónomo' && s.badge === 'Click'), 'Salida 4 incluye Metrónomo sintético activo');

console.log('outputMonitor: OK');
