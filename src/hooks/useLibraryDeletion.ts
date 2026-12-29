import { useState } from 'react';
import { audioEngine } from '../audio/audioEngine';
import { deleteProjectFromDb } from '../storage/projectDb';
import { projectSaves } from '../storage/projectSaves';
import { deleteProjectNativeCache } from '../utils/nativeDialog';
import type { SongProject, TransportState } from '../types/project';

interface Deps {
  projects: SongProject[];
  currentProject: SongProject | null;
  currentProjectRef: React.MutableRefObject<SongProject | null>;
  transport: TransportState;
  isDesktopApp: boolean;
  setProjects: React.Dispatch<React.SetStateAction<SongProject[]>>;
  setCurrentProject: React.Dispatch<React.SetStateAction<SongProject | null>>;
  showToast: (msg: string) => void;
  /** Cancela cualquier `activateProject` pendiente para evitar que reviva una canción borrada. */
  cancelPendingActivation?: () => void;
}

/** Eliminar una canción de la biblioteca (tras confirmarlo): los archivos originales no se tocan. */
export function useLibraryDeletion({
  projects,
  currentProject,
  currentProjectRef,
  transport,
  isDesktopApp,
  setProjects,
  setCurrentProject,
  showToast,
  cancelPendingActivation,
}: Deps) {
  const [songToDeleteFromLibrary, setSongToDeleteFromLibrary] = useState<SongProject | null>(null);

  const confirmDeleteFromLibrary = async () => {
    if (!songToDeleteFromLibrary) return;
    const song = songToDeleteFromLibrary;
    setSongToDeleteFromLibrary(null);

    if (currentProjectRef.current?.id === song.id) {
      cancelPendingActivation?.();
      if (audioEngine.getTransportState().isPlaying) {
        audioEngine.stop();
      }
    } else {
      cancelPendingActivation?.();
    }

    audioEngine.evictSongFromRamCache(song.id);
    // Antes de borrar: un guardado diferido (un fader movido hace menos de 400 ms) o ya en curso volvería a crear la
    // canción en la biblioteca justo después. Se descarta lo pendiente, se espera lo que ya iba y se ignora lo nuevo.
    await projectSaves.cancel(song.id);
    let cacheError: string | null = null;
    try {
      ({ cacheError } = await deleteProjectFromDb(song.id));
    } catch (err) {
      // La biblioteca no pudo borrarla: se queda en pantalla (quitarla la haría reaparecer al reabrir la app).
      console.error('[Library] No se pudo eliminar la canción:', err);
      showToast(`No se pudo eliminar "${song.title}" de la biblioteca. Detalle en la consola.`);
      return;
    }
    if (isDesktopApp) {
      try {
        await deleteProjectNativeCache(song.id);
      } catch (err) {
        console.error('[Cache] Error al eliminar carpeta de caché nativa:', err);
        cacheError = cacheError ?? String(err);
      }
    }
    if (cacheError) {
      showToast(`"${song.title}" se eliminó, pero no se pudo borrar su caché de audio (queda ocupando disco). Detalle en la consola.`);
    }

    // Usar actualización funcional y ref actual: tras el `await`, la lista de `projects` del cierre puede estar vieja.
    void projects;
    void currentProject;
    void transport;
    setProjects((prev) => prev.filter((p) => p.id !== song.id));
    if (currentProjectRef.current?.id === song.id) {
      setCurrentProject(null);
    }
    if (!cacheError) showToast(`"${song.title}" eliminada de la biblioteca (archivos originales intactos)`);
  };

  return { songToDeleteFromLibrary, setSongToDeleteFromLibrary, confirmDeleteFromLibrary };
}
