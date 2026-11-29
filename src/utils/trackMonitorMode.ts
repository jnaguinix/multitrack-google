/**
 * Modos de envío a auriculares de una pista de instrumento:
 * - Normal (`monitor: false, monitorOnly: false`): suena solo afuera (Main).
 * - `Aur.` (`monitor: true, monitorOnly: false`): suena afuera (Main) y también en auriculares (Monitor).
 * - `Int.` (`monitor: false, monitorOnly: true`): suena únicamente en auriculares (Monitor), nunca sale afuera.
 *
 * Ambos botones son mutuamente excluyentes para que nunca haya dos modos contradictorios encendidos a la vez.
 */
import type { SongProject, TrackChannel } from '../types/project';

type MonitorFields = Pick<TrackChannel, 'monitor' | 'monitorOnly'>;

/** Alterna «Aur.» (sala + auriculares). Al encenderlo apaga «Int.». */
export function toggleTrackMonitor<T extends MonitorFields>(track: T): T {
  const nextMonitor = !track.monitor;
  return {
    ...track,
    monitor: nextMonitor,
    ...(nextMonitor && track.monitorOnly ? { monitorOnly: false } : {}),
  };
}

/** Alterna «Int.» (solo auriculares, nunca sale al público). Al encenderlo apaga «Aur.». */
export function toggleTrackMonitorOnly<T extends MonitorFields>(track: T): T {
  const nextMonitorOnly = !track.monitorOnly;
  return {
    ...track,
    monitorOnly: nextMonitorOnly,
    ...(nextMonitorOnly && track.monitor ? { monitor: false } : {}),
  };
}

/** `true` si la pista alimenta el bus de auriculares (`Monitor`), ya sea en modo `Aur.` o `Int.`. */
export function isTrackSentToMonitor(track: MonitorFields): boolean {
  return Boolean(track.monitor || track.monitorOnly);
}

/** `true` si alguna pista (o el pad) está enviando señal al fader maestro `Monitor`. */
export function hasAnyMonitorSend(
  project: Pick<SongProject, 'padOnly' | 'padMonitor' | 'tracks'>
): boolean {
  if (project.padOnly) return Boolean(project.padMonitor);
  return project.tracks.some((tr) => isTrackSentToMonitor(tr));
}
