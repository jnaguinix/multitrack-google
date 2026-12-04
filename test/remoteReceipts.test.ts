// Acuses del puente remoto (plan 3.3, H19): «applied» solo cuando el motor confirmó la orden, no cuando cambió el estado de React.
import { ControlQueue } from '../src/audio/controlQueue';
import { applyMix, matches, receiptFor, snapshot, targets, type Dispatch } from '../desktop/frontend/remoteState';
import type { SongProject, TransportState } from '../src/types/project';

function assert(condition: boolean, msg: string) {
  if (!condition) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const command: Dispatch = {
  id: 7,
  projectId: 'p',
  trackId: 't1',
  command: { type: 'setTrackMute', revision: 1, trackIndex: 0, muted: true },
};
const base = { targets: true, matches: true, engine: { idle: true, errors: 0 }, errorsAtDispatch: 0, pastDeadline: false };

// --- receiptFor ------------------------------------------------------------------------------------------------
assert(receiptFor(command, base) === 'applied', 'estado actualizado y motor en reposo sin errores: applied');
assert(receiptFor(command, { ...base, engine: { idle: false, errors: 0 } }) === null,
  'estado actualizado pero el motor aún no confirmó: se espera (antes ya decía applied)');
assert(receiptFor(command, { ...base, engine: { idle: false, errors: 0 }, pastDeadline: true }) === 'unconfirmed',
  'el motor no confirma a tiempo: unconfirmed');
assert(receiptFor(command, { ...base, engine: { idle: true, errors: 1 }, errorsAtDispatch: 0 }) === 'unconfirmed',
  'el motor rechazó una orden desde el envío: unconfirmed, nunca applied');
assert(receiptFor(command, { ...base, engine: { idle: false, errors: 1 }, errorsAtDispatch: 0 }) === 'unconfirmed',
  'el error se informa sin esperar a que la cola se vacíe');
assert(receiptFor(command, { ...base, engine: { idle: true, errors: 3 }, errorsAtDispatch: 3 }) === 'applied',
  'errores anteriores al envío no cuentan');
assert(receiptFor(command, { ...base, targets: false }) === 'stale', 'ya no apunta a esta canción o revisión: stale');
assert(receiptFor(command, { ...base, matches: false }) === null, 'el estado aún no cambió: se espera');
assert(receiptFor(command, { ...base, matches: false, pastDeadline: true }) === 'unconfirmed', 'el estado no cambió a tiempo: unconfirmed');

// --- ControlQueue cuenta los errores del motor --------------------------------------------------------------------
async function main() {
  let fail = false;
  const queue = new ControlQueue(
    () => async () => { if (fail) throw new Error('rechazado'); },
    () => {},
  );
  assert(queue.errorCount === 0, 'sin errores al empezar');
  queue.enqueue({ key: 'a', cmd: 'audio_set_track_controls', args: { trackId: 'a' } });
  await queue.idle();
  assert(queue.errorCount === 0, 'una orden buena no cuenta error');
  fail = true;
  queue.enqueue({ key: 'a', cmd: 'audio_set_track_controls', args: { trackId: 'a' } });
  await queue.idle();
  assert(queue.errorCount === 1, 'una orden rechazada suma un error');

  // --- Orden alfabético + Click/Guía al final, Aur./Int. exclusivos y Main/Monitor ---
  const proj = {
    id: 'song-1',
    title: 'Prueba',
    artist: 'Test',
    bpm: 120,
    beatsPerBar: 4,
    beatUnit: 4,
    keySignature: 'C',
    durationSec: 120,
    masterGain: 1,
    monitorGain: 0.9,
    sections: [],
    tracks: [
      { id: 'c1', name: 'Click', role: 'click', color: '#0891B2', gain: 1, pan: 0, muted: false, soloed: false, bus: 'cue-click', peaks: [] },
      { id: 'p1', name: 'Piano', role: 'keys', color: '#0891B2', gain: 1, pan: 0, muted: false, soloed: false, bus: 'main', peaks: [] },
      { id: 'g1', name: 'Guía', role: 'guide', color: '#0284C7', gain: 1, pan: 0, muted: false, soloed: false, bus: 'cue-click', peaks: [] },
      { id: 'b1', name: 'Bajo', role: 'bass', color: '#DC2626', gain: 1, pan: 0, muted: false, soloed: false, bus: 'main', peaks: [] },
    ],
    updatedAt: 0,
  } as unknown as SongProject;
  const tr = { isPlaying: false, isMountingSong: false, isVamping: false, currentTimeSec: 0, totalDurationSec: 120 } as unknown as TransportState;
  const snap = snapshot({ project: proj, setlist: [proj], activating: false }, tr, 1, undefined, 1000);
  assert(snap.tracks.map((t) => t.name).join(',') === 'Bajo,Piano,Click,Guía', 'orden alfabético y Click/Guía al final');
  assert(snap.tracks[0].canMonitor && snap.tracks[1].canMonitor && !snap.tracks[2].canMonitor && !snap.tracks[3].canMonitor, 'solo instrumentos permiten Aur./Int.');
  assert(snap.masterGain === 1 && snap.monitorGain === 0.9, 'snapshot incluye Main y Monitor');

  const dAur: Dispatch = { id: 1, projectId: 'song-1', trackId: 'b1', command: { type: 'setTrackMonitor', revision: 1, trackIndex: 0, monitor: true } };
  assert(targets(dAur, proj, 1), 'targets resuelve por orden mostrado');
  const pAur = applyMix(proj, [dAur]);
  assert(matches(dAur, pAur) && pAur.tracks.find((t) => t.id === 'b1')!.monitor === true, 'Aur. se aplica en la pista correcta');

  const dInt: Dispatch = { id: 2, projectId: 'song-1', trackId: 'b1', command: { type: 'setTrackMonitorOnly', revision: 1, trackIndex: 0, monitorOnly: true } };
  const pInt = applyMix(pAur, [dInt]);
  const bajoInt = pInt.tracks.find((t) => t.id === 'b1')!;
  assert(matches(dInt, pInt) && bajoInt.monitorOnly === true && bajoInt.monitor === false, 'Int. apaga Aur. (exclusión mutua)');

  const dMain: Dispatch = { id: 3, projectId: 'song-1', trackId: '__master__', command: { type: 'setMasterGain', revision: 1, gain: 0.75 } };
  const dMon: Dispatch = { id: 4, projectId: 'song-1', trackId: '__monitor__', command: { type: 'setMonitorGain', revision: 1, gain: 0.5 } };
  assert(targets(dMain, pInt, 1) && targets(dMon, pInt, 1), 'comandos maestros apuntan a la canción actual');
  const pMast = applyMix(pInt, [dMain, dMon]);
  assert(matches(dMain, pMast) && matches(dMon, pMast) && pMast.masterGain === 0.75 && pMast.monitorGain === 0.5, 'Main y Monitor se aplican y confirman');

  console.log('remoteReceipts: OK');
}
void main();
