
import type { SongProject, SongSection, TrackChannel, TransportState } from '../../src/types/project';
import { isInstrumentTrack, orderTracksForDisplay } from '../../src/utils/instrumentCatalog';

export type Command =
  | { type: 'setTrackGain'; revision: number; trackIndex: number; gain: number }
  | { type: 'setTrackMute'; revision: number; trackIndex: number; muted: boolean }
  | { type: 'setTrackPan'; revision: number; trackIndex: number; pan: number }
  | { type: 'setTrackSolo'; revision: number; trackIndex: number; soloed: boolean }
  | { type: 'setTrackMonitor'; revision: number; trackIndex: number; monitor: boolean }
  | { type: 'setTrackMonitorOnly'; revision: number; trackIndex: number; monitorOnly: boolean }
  | { type: 'setMasterGain'; revision: number; gain: number }
  | { type: 'setMonitorGain'; revision: number; gain: number };

export interface Dispatch {
  id: number;
  projectId: string;
  trackId: string;
  command: Command;
}

export interface Receipt {
  id: number;
  outcome: 'applied' | 'stale' | 'superseded' | 'unconfirmed';
}

export type Source = {
  project: SongProject | null;
  setlist: SongProject[];
  activating: boolean;
};

export type Clock = {
  positionSec: number;
  durationSec: number;
  sampledAtMs: number;
  rate: number;
  playing: boolean;
};

function orderedTracks(project: SongProject | null | undefined): TrackChannel[] {
  return project ? orderTracksForDisplay(project.tracks) : [];
}

export function trackIdentity(project: SongProject | null): string {
  return JSON.stringify(project ? [project.id, orderedTracks(project).map((track) => track.id)] : null);
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff ? value : fallback;
}

function song(project: SongProject | undefined | null) {
  return project ? {
    id: project.id,
    title: project.title,
    key: project.keySignature || '—',
    bpm: Number.isFinite(project.bpm) && project.bpm > 0 ? project.bpm : 120,
    beatsPerBar: positiveInteger(project.beatsPerBar, 4),
    beatUnit: positiveInteger(project.beatUnit, 4),
  } : null;
}

function section(section: SongSection | undefined) {
  return section ? { name: section.name, startSec: section.startTimeSec } : null;
}

/** Mapa de secciones para los teléfonos: nombre, tramo y color, ordenadas por inicio. */
function sectionMap(project: SongProject | null | undefined) {
  return [...(project?.sections ?? [])]
    .sort((a, b) => a.startTimeSec - b.startTimeSec)
    .map((entry) => ({
      name: entry.name,
      startSec: entry.startTimeSec,
      endSec: entry.endTimeSec,
      color: entry.color || '',
    }));
}

export function snapshot(
  source: Source,
  transport: TransportState,
  revision: number,
  previousClock: Clock | undefined,
  nowMs: number,
) {
  const { project, setlist, activating } = source;
  const currentIndex = project ? setlist.findIndex((entry) => entry.id === project.id) : -1;
  const active = project?.sections.find((entry) => entry.id === transport.activeSectionId);
  const upcoming = project?.sections.reduce<SongSection | undefined>((next, candidate) => {
    const after = active?.startTimeSec ?? transport.currentTimeSec;
    return candidate.startTimeSec > after && (!next || candidate.startTimeSec < next.startTimeSec)
      ? candidate : next;
  }, undefined);
  const queued = section(project?.sections.find((entry) => entry.id === transport.queuedSectionId));
  const playing = Boolean(project && transport.isPlaying && !activating && !transport.isMountingSong);
  // El tono ya no altera la velocidad: la canción avanza un segundo por segundo (antes subía 2^(tono/12)).
  const rate = playing ? 1 : 0;
  const positionSec = project ? transport.currentTimeSec : 0;
  const durationSec = project ? transport.totalDurationSec : 0;
  const elapsedMs = previousClock ? nowMs - previousClock.sampledAtMs : 0;
  const predicted = previousClock ? previousClock.positionSec + elapsedMs / 1000 * previousClock.rate : 0;
  const canReuse = previousClock && previousClock.playing === playing && previousClock.rate === rate
    && previousClock.durationSec === durationSec
    && (playing ? elapsedMs >= 0 && elapsedMs < 1000 && Math.abs(predicted - positionSec) < 0.12
      : previousClock.positionSec === positionSec);

  const ordered = orderedTracks(project);
  return {
    revision,
    acceptingCommands: Boolean(project && !activating && !transport.isMountingSong),
    currentSong: song(project),
    nextSong: song(setlist[currentIndex + 1]),
    setlist: setlist.map(song),
    currentSection: section(active),
    nextSection: section(upcoming),
    queuedJump: queued && { section: queued, targetBar: transport.queuedTargetBar },
    sections: sectionMap(project),
    vamping: transport.isVamping,
    clock: canReuse ? previousClock : { positionSec, durationSec, sampledAtMs: nowMs, rate, playing },
    masterGain: project && Number.isFinite(project.masterGain) ? project.masterGain : 1,
    monitorGain: project && Number.isFinite(project.monitorGain) ? (project.monitorGain as number) : 1,
    tracks: ordered.map((track) => ({
      id: track.id,
      name: track.name,
      color: track.color || '',
      gain: track.gain,
      muted: track.muted,
      pan: Number.isFinite(track.pan) ? track.pan : 0,
      soloed: Boolean(track.soloed),
      monitor: Boolean(track.monitor),
      monitorOnly: Boolean(track.monitorOnly),
      canMonitor: isInstrumentTrack(track),
    })),
  };
}

export function targets(command: Dispatch, project: SongProject | null, revision: number): boolean {
  if (project?.id !== command.projectId || command.command.revision !== revision) return false;
  if (command.command.type === 'setMasterGain' || command.command.type === 'setMonitorGain') return true;
  return orderedTracks(project)[command.command.trackIndex]?.id === command.trackId;
}

/**
 * Qué acuse corresponde a un comando remoto pendiente (`null` = todavía no se puede decir, se espera).
 * `applied` exige las dos cosas: que el estado de la interfaz ya refleje el cambio Y que el motor haya confirmado
 * todas las órdenes enviadas sin rechazar ninguna desde el envío del comando (plan 3.3, H19). Antes bastaba lo
 * primero, y el teléfono veía «aplicado» con la orden aún en la cola o rechazada por el motor.
 */
export function receiptFor(
  _command: Dispatch,
  ctx: {
    targets: boolean;
    matches: boolean;
    engine: { idle: boolean; errors: number };
    errorsAtDispatch: number;
    pastDeadline: boolean;
  },
): Receipt['outcome'] | null {
  if (!ctx.targets) return 'stale';
  if (ctx.engine.errors > ctx.errorsAtDispatch) return 'unconfirmed';
  if (ctx.matches && ctx.engine.idle) return 'applied';
  return ctx.pastDeadline ? 'unconfirmed' : null;
}

export function matches(command: Dispatch, project: SongProject): boolean {
  const c = command.command;
  if (c.type === 'setMasterGain') {
    const cur = Number.isFinite(project.masterGain) ? project.masterGain : 1;
    return Math.abs(cur - c.gain) < 1e-4;
  }
  if (c.type === 'setMonitorGain') {
    const cur = Number.isFinite(project.monitorGain) ? (project.monitorGain as number) : 1;
    return Math.abs(cur - c.gain) < 1e-4;
  }
  const track = project.tracks.find((t) => t.id === command.trackId);
  if (!track) return false;
  switch (c.type) {
    case 'setTrackGain': return Math.abs(track.gain - c.gain) < 1e-4;
    case 'setTrackMute': return Boolean(track.muted) === c.muted;
    case 'setTrackPan': return Math.abs((Number.isFinite(track.pan) ? track.pan : 0) - c.pan) < 1e-4;
    case 'setTrackSolo': return Boolean(track.soloed) === c.soloed;
    case 'setTrackMonitor':
      return Boolean(track.monitor) === c.monitor && (!c.monitor || !track.monitorOnly);
    case 'setTrackMonitorOnly':
      return Boolean(track.monitorOnly) === c.monitorOnly && (!c.monitorOnly || !track.monitor);
  }
}

export function applyMix(project: SongProject, commands: Dispatch[]): SongProject {
  let next: SongProject = { ...project, tracks: [...project.tracks] };
  for (const { trackId, command } of commands) {
    if (command.type === 'setMasterGain') {
      next = { ...next, masterGain: command.gain };
      continue;
    }
    if (command.type === 'setMonitorGain') {
      next = { ...next, monitorGain: command.gain };
      continue;
    }
    const idx = next.tracks.findIndex((t) => t.id === trackId);
    if (idx < 0) continue;
    const prev = next.tracks[idx];
    switch (command.type) {
      case 'setTrackGain':
        next.tracks[idx] = { ...prev, gain: command.gain };
        break;
      case 'setTrackMute':
        next.tracks[idx] = { ...prev, muted: command.muted };
        break;
      case 'setTrackPan':
        next.tracks[idx] = { ...prev, pan: command.pan };
        break;
      case 'setTrackSolo':
        next.tracks[idx] = { ...prev, soloed: command.soloed };
        break;
      case 'setTrackMonitor':
        // Exclusión mutua con Int.: activar Aur. apaga Int.
        next.tracks[idx] = command.monitor
          ? { ...prev, monitor: true, monitorOnly: false }
          : { ...prev, monitor: false };
        break;
      case 'setTrackMonitorOnly':
        // Exclusión mutua con Aur.: activar Int. apaga Aur.
        next.tracks[idx] = command.monitorOnly
          ? { ...prev, monitorOnly: true, monitor: false }
          : { ...prev, monitorOnly: false };
        break;
    }
  }
  return next;
}
