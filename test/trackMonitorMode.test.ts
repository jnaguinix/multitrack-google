import assert from 'node:assert/strict';
import {
  hasAnyMonitorSend,
  isTrackSentToMonitor,
  toggleTrackMonitor,
  toggleTrackMonitorOnly,
} from '../src/utils/trackMonitorMode';
import { desiredTrack, diffProjectControls, findTrackMismatches, initialTrackControl } from '../src/audio/controlSync';
import { planReimportedTracks } from '../src/utils/nativeImportPlan';
import type { SongProject, TrackChannel } from '../src/types/project';

function makeTrack(overrides: Partial<TrackChannel> = {}): TrackChannel {
  return {
    id: 'stem-01',
    name: 'Guitarra',
    role: 'guitar',
    color: '#059669',
    gain: 1,
    pan: 0,
    muted: false,
    soloed: false,
    bus: 'main',
    peaks: [],
    fileName: 'Guitar.wav',
    filePath: '/songs/test/Guitar.wav',
    ...overrides,
  };
}

function makeProject(tracks: TrackChannel[]): SongProject {
  return {
    id: 'song-1',
    title: 'Prueba',
    artist: 'Banda',
    bpm: 120,
    beatsPerBar: 4,
    beatUnit: 4,
    keySignature: 'C Major',
    totalBars: 32,
    quantizeMode: 'section-end',
    splitRoutingMode: 'stereo',
    clickEnabled: false,
    clickGain: 1,
    clickSubdivision: 1,
    masterGain: 1,
    pitchSemitones: 0,
    sections: [],
    tracks,
    updatedAt: 0,
  };
}

// 1. Exclusión mutua entre «Aur.» y «Int.» (solo auriculares)
{
  const base = makeTrack();
  assert.equal(isTrackSentToMonitor(base), false);

  const soloInt = toggleTrackMonitorOnly(base);
  assert.equal(soloInt.monitorOnly, true);
  assert.equal(Boolean(soloInt.monitor), false);
  assert.equal(isTrackSentToMonitor(soloInt), true);

  // Activar «Aur.» desde «Int.» apaga «Int.» para que no queden dos modos contradictorios.
  const ambos = toggleTrackMonitor(soloInt);
  assert.equal(ambos.monitor, true);
  assert.equal(ambos.monitorOnly, false);

  // Activar «Int.» desde «Aur.» apaga «Aur.».
  const vuelveInt = toggleTrackMonitorOnly(ambos);
  assert.equal(vuelveInt.monitorOnly, true);
  assert.equal(vuelveInt.monitor, false);

  // Volver a pulsar «Int.» la regresa a salida normal (sala).
  const normal = toggleTrackMonitorOnly(vuelveInt);
  assert.equal(normal.monitorOnly, false);
  assert.equal(normal.monitor, false);
  assert.equal(isTrackSentToMonitor(normal), false);
}

// 2. El bus Monitor se ilumina tanto con «Aur.» como con «Int.»
{
  assert.equal(hasAnyMonitorSend(makeProject([makeTrack()])), false);
  assert.equal(hasAnyMonitorSend(makeProject([makeTrack({ monitor: true })])), true);
  assert.equal(hasAnyMonitorSend(makeProject([makeTrack({ monitorOnly: true })])), true);
  assert.equal(hasAnyMonitorSend({ padOnly: true, padMonitor: true, tracks: [] }), true);
  assert.equal(hasAnyMonitorSend({ padOnly: true, padMonitor: false, tracks: [] }), false);
}

// 3. ControlSync: initialTrackControl, diff y reconciliación incluyen monitorOnly
{
  const t0 = makeTrack();
  const t1 = toggleTrackMonitorOnly(t0);
  assert.equal(initialTrackControl(t1).monitorOnly, true);
  assert.equal(initialTrackControl(t1).monitor, false);

  const ops = diffProjectControls(makeProject([t0]), makeProject([t1]));
  assert.equal(ops.length, 1);
  assert.equal(ops[0].cmd, 'audio_set_track_controls');
  assert.equal(ops[0].args.monitorOnly, true);

  const mismatches = findTrackMismatches(
    [desiredTrack(t1)],
    [
      {
        trackId: t1.id,
        gain: 1,
        pan: 0,
        muted: false,
        soloed: false,
        bus: 'main',
        monitor: false,
        monitorOnly: false,
      },
    ]
  );
  assert.equal(mismatches.length, 1);
  assert.deepEqual(mismatches[0].fields, ['monitorOnly']);
}

// 4. Reimportación conserva monitorOnly
{
  const prev = makeProject([makeTrack({ id: 'stem-01', monitorOnly: true, gain: 0.7 })]);
  const fresh = [makeTrack({ id: 'stem-99', monitorOnly: undefined, gain: 1 })];
  const { tracks } = planReimportedTracks(fresh, prev);
  assert.equal(tracks[0].monitorOnly, true);
  assert.equal(tracks[0].gain, 0.7);
}

console.log('trackMonitorMode: OK');
