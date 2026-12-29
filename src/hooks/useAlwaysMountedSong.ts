import { useEffect } from 'react';
import { pickSongToMount } from '../utils/songToMount';
import type { SongProject } from '../types/project';

interface Deps {
  projects: SongProject[];
  currentProject: SongProject | null;
  setlistQueue: SongProject[];
  /** Hay una canción montándose o una importación en curso: no se monta otra encima. */
  busy: boolean;
  /** El usuario vació el setlist (o quitó la última canción): no volver a montar otra de la biblioteca. */
  suppressed?: boolean;
  activateProject: (project: SongProject, predecoded?: undefined, play?: boolean) => Promise<unknown>;
}

/**
 * El DAW mantiene una canción montada al abrir la app, al importar la primera o al borrar la que estaba montada
 * (la primera del setlist o, sin setlist, la más reciente), **salvo** cuando el usuario vació el setlist o quitó
 * su última canción (`suppressed`). Solo monta (en pausa, 00:00): nunca reproduce.
 */
export function useAlwaysMountedSong({
  projects,
  currentProject,
  setlistQueue,
  busy,
  suppressed = false,
  activateProject,
}: Deps) {
  useEffect(() => {
    if (currentProject || busy || suppressed) return;
    const song = pickSongToMount(projects, setlistQueue);
    if (!song) return;
    void activateProject(song, undefined, false);
  }, [currentProject, busy, suppressed, projects, setlistQueue, activateProject]);
}
