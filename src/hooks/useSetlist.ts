import { logAsyncError } from '../utils/asyncErrors';
import { SongProject, TransportState } from '../types/project';
import { nativeAudioEngine } from '../audio/nativeAudioEngine';
import { audioEngine } from '../audio/audioEngine';
import { projectSaves } from '../storage/projectSaves';
import { deleteProjectNativeCache } from '../utils/nativeDialog';
import {
  clearDesktopSetlist,
  loadDesktopSongPeaks,
  removeSongFromDesktopSetlist,
  reorderDesktopSetlist,
} from '../storage/desktopLibrary';
import { songLacksPeaks, withSongPeaks } from '../utils/songPeaks';
import { isPadOnlySong } from '../utils/padSong';

interface UseSetlistDeps {
  projectsRef: React.MutableRefObject<SongProject[]>;
  currentProject: SongProject | null;
  currentProjectRef: React.MutableRefObject<SongProject | null>;
  setProjects: React.Dispatch<React.SetStateAction<SongProject[]>>;
  setCurrentProject: React.Dispatch<React.SetStateAction<SongProject | null>>;
  showToast: (msg: string) => void;
  isDesktopApp: boolean;
  setMissingNativeCache: React.Dispatch<React.SetStateAction<boolean>>;
  setMissingFolderSong: React.Dispatch<React.SetStateAction<SongProject | null>>;
  transport: TransportState;
  setlistQueue: SongProject[];
  handleLoadProjectImmediately: (projectId: string, autoPlay?: boolean) => Promise<void>;
  /** Evita que `useAlwaysMountedSong` remonte una canción de la biblioteca tras vaciar el setlist. */
  onSetAutoMountSuppressed?: (suppressed: boolean) => void;
  /** Cancela una activación pendiente al vaciar el setlist o quitar la última canción. */
  cancelPendingActivation?: () => void;
}

export function useSetlist({
  projectsRef,
  currentProject,
  currentProjectRef,
  setProjects,
  setCurrentProject,
  showToast,
  isDesktopApp,
  setMissingNativeCache,
  setMissingFolderSong,
  transport,
  setlistQueue,
  handleLoadProjectImmediately,
  onSetAutoMountSuppressed,
  cancelPendingActivation,
}: UseSetlistDeps) {
  const handleAddToSetlist = (projectId: string) => {
    const song = projectsRef.current.find((x) => x.id === projectId);
    if (!song) return;

    if (song.inSetlist) {
      showToast(`"${song.title}" ya está en el Setlist`);
      return;
    }

    // Pide a Rust los picos de la canción (su archivo de picos o, si no existe, la caché PCM) y los une a la canción en
    // la lista y, si es la montada, a la montada. Se llama al añadirla y otra vez cuando termina de generarse su caché:
    // una canción recién importada no tiene archivo de picos hasta que la caché existe, y sin esto su onda salía plana.
    const refreshPeaks = () => {
      loadDesktopSongPeaks(projectId)
        .then((peaks) => {
          if (Object.keys(peaks).length === 0) return;
          setProjects((prev) => prev.map((p) => (p.id === projectId ? withSongPeaks(p, peaks) : p)));
          const mounted = currentProjectRef.current;
          if (mounted?.id === projectId && songLacksPeaks(mounted)) setCurrentProject(withSongPeaks(mounted, peaks));
        })
        .catch(logAsyncError('leer los picos de la canción'));
    };

    const doAdd = () => {
      const latestSong = projectsRef.current.find((x) => x.id === projectId);
      if (!latestSong) return;
      if (latestSong.inSetlist) {
        showToast(`"${latestSong.title}" ya está en el Setlist`);
        return;
      }

      // In desktop, ensure native PCM cache is generated for this song
      if (isDesktopApp) {
        if (nativeAudioEngine.isProjectImporting(latestSong.id)) {
          showToast(`"${latestSong.title}": la caché ya se está generando (${nativeAudioEngine.formatImportProgress(latestSong.id) ?? '...'}).`);
        } else {
          nativeAudioEngine
            .checkProjectCacheStatus(latestSong)
            .then(async (status) => {
              if (status.isReady) return;
              if (latestSong.tracks.length === 0) return;
              if (!projectsRef.current.find((x) => x.id === latestSong.id)?.inSetlist) return;
              showToast(`Generando caché para "${latestSong.title}"...`);
              const ok = await nativeAudioEngine.generateNativeCacheForProject(latestSong);
              const stillInSetlist = Boolean(projectsRef.current.find((x) => x.id === latestSong.id)?.inSetlist);
              if (ok) {
                if (currentProjectRef.current?.id === latestSong.id) setMissingNativeCache(false);
                if (stillInSetlist) {
                  showToast(`"${latestSong.title}": lista para sonar.`);
                  refreshPeaks();
                }
              } else if (stillInSetlist) {
                showToast(`No se pudo generar la caché de "${latestSong.title}". Revisa que los archivos originales existan.`);
              }
            })
            .catch((err: any) => {
              console.error('[Cache] Error generando caché al añadir al setlist:', err);
              showToast(`Error al generar la caché de "${latestSong.title}": ${err?.message || err}`);
            });
        }
      }

      const prev = projectsRef.current;
      const maxOrder = prev.reduce(
        (max, item) => (item.inSetlist ? Math.max(max, item.setlistOrder ?? 0) : max),
        -1
      );
      const updatedSong: SongProject = {
        ...latestSong,
        inSetlist: true,
        setlistOrder: maxOrder + 1,
      };
      const nextList = prev.map((p) => (p.id === projectId ? updatedSong : p));
      projectsRef.current = nextList;
      setProjects(nextList);
      onSetAutoMountSuppressed?.(false);
      void projectSaves.saveNow(updatedSong);
      if (currentProjectRef.current?.id === projectId) {
        setCurrentProject({
          ...currentProjectRef.current,
          inSetlist: true,
          setlistOrder: updatedSong.setlistOrder,
        });
      }
      showToast(`"${updatedSong.title}" añadida al Setlist`);

      // La biblioteca solo trae los picos de las canciones que ya estaban en el setlist: la ficha de esta necesita
      // los suyos para dibujar su mini onda sin tener que abrirla.
      if (isDesktopApp && songLacksPeaks(latestSong)) refreshPeaks();
    };

    if (isDesktopApp && song.folderPath) {
      const invoke = (window as any).__TAURI__?.core?.invoke;
      const filePaths = song.tracks.filter((t) => t.filePath).map((t) => t.filePath!);
      if (invoke && filePaths.length > 0) {
        invoke('audio_check_files_exist', { paths: filePaths })
          .then((results: boolean[]) => {
            const allExist = results.every(Boolean);
            if (!allExist) {
              setMissingFolderSong(song);
            } else {
              doAdd();
            }
          })
          .catch(() => doAdd());
        return;
      }
    }

    doAdd();
  };

  // El cambio del setlist ya se ve en pantalla; si Rust no lo pudo guardar, el del disco quedaría distinto del que se
  // ve (al reabrir volvería el anterior): se registra con su contexto y se avisa.
  const warnSetlistNotSaved = (context: string) => (error: unknown) => {
    logAsyncError(context)(error);
    showToast('No se pudo guardar el cambio del Setlist en la biblioteca. Al reabrir la app puede volver el anterior.');
  };

  const handleCreatePadSong = (song: SongProject) => {
    onSetAutoMountSuppressed?.(false);
    const nextList = [...projectsRef.current, song];
    projectsRef.current = nextList;
    setProjects(nextList);
    void projectSaves.saveNow(song);
    void handleLoadProjectImmediately(song.id, false);
    showToast(`"${song.title}" añadida al Setlist (Pad + Click)`);
  };

  const handleRemoveFromSetlist = (projectId: string) => {
    const song = projectsRef.current.find((x) => x.id === projectId);
    const padOnly = isPadOnlySong(song);
    const wasMounted = currentProjectRef.current?.id === projectId;

    // 1. If currently playing this song, stop playback first
    if (wasMounted && transport.isPlaying) {
      audioEngine.stop();
    }

    // 2. Canciones sin secuencia viven solo en el Setlist (se eliminan en memoria y disco);
    // las canciones normales siguen en la Biblioteca y se compacta `setlistOrder` igual que en Rust.
    const prev = projectsRef.current;
    const remainingOrdered = prev
      .filter((p) => p.inSetlist && p.id !== projectId)
      .sort((a, b) => (a.setlistOrder ?? Number.MAX_SAFE_INTEGER) - (b.setlistOrder ?? Number.MAX_SAFE_INTEGER));
    const orderMap = new Map<string, number>();
    remainingOrdered.forEach((item, idx) => orderMap.set(item.id, idx));

    const updatedNormalSongs: SongProject[] = [];
    const nextList = prev.flatMap((p) => {
      if (p.id === projectId) {
        if (padOnly) return [];
        const updated: SongProject = { ...p, inSetlist: false, setlistOrder: undefined };
        updatedNormalSongs.push(updated);
        return [updated];
      }
      const nextOrder = orderMap.get(p.id);
      if (nextOrder !== undefined && p.setlistOrder !== nextOrder) {
        const updated: SongProject = { ...p, setlistOrder: nextOrder };
        updatedNormalSongs.push(updated);
        return [updated];
      }
      return [p];
    });

    if (padOnly) {
      void projectSaves.cancel(projectId);
    }

    // Actualizamos `projectsRef` sincrónicamente ANTES de tocar `currentProject` para que
    // `useAlwaysMountedSong` nunca vea una lista vieja ni remonte una canción eliminada.
    projectsRef.current = nextList;
    setProjects(nextList);

    if (!isDesktopApp) {
      for (const updated of updatedNormalSongs) {
        void projectSaves.saveNow(updated);
      }
    }

    if (isDesktopApp) {
      if (padOnly) {
        removeSongFromDesktopSetlist(projectId).catch(warnSetlistNotSaved('quitar la canción sin secuencia del setlist'));
      } else {
        // Antes se guarda lo pendiente de esa canción (un fader movido hace un instante): un guardado diferido que llegara
        // después la volvería a marcar como parte del setlist.
        projectSaves
          .flush(projectId)
          .then(() => removeSongFromDesktopSetlist(projectId))
          .catch(warnSetlistNotSaved('quitar la canción del setlist en la biblioteca'));
      }
    }

    if (wasMounted) {
      if (remainingOrdered.length > 0) {
        void handleLoadProjectImmediately(remainingOrdered[0].id, false);
      } else {
        cancelPendingActivation?.();
        onSetAutoMountSuppressed?.(true);
        setMissingNativeCache(false);
        setCurrentProject(null);
      }
    } else if (remainingOrdered.length === 0) {
      onSetAutoMountSuppressed?.(true);
    } else if (currentProjectRef.current) {
      const mountedOrder = orderMap.get(currentProjectRef.current.id);
      if (mountedOrder !== undefined && currentProjectRef.current.setlistOrder !== mountedOrder) {
        setCurrentProject({ ...currentProjectRef.current, setlistOrder: mountedOrder });
      }
    }

    // 3. Limpiar caché en RAM/disco (después de detener y comenzar a desmontar la canción)
    if (!padOnly) {
      audioEngine.evictSongFromRamCache(projectId);
      if (isDesktopApp && !nativeAudioEngine.isProjectImporting(projectId)) {
        deleteProjectNativeCache(projectId).catch((err: any) => {
          console.warn('[Cache] Error eliminando caché al quitar del setlist:', err);
        });
      }
    }

    showToast(
      song
        ? padOnly
          ? `"${song.title}" quitada del Setlist`
          : `"${song.title}" quitada de la sesión (conservada en biblioteca)`
        : 'Canción quitada de la sesión'
    );
  };

  const handleClearSetlist = async () => {
    // 1. If playing, stop playback first
    if (transport.isPlaying) {
      audioEngine.stop();
    }

    const queue = [...setlistQueue];
    if (queue.length === 0) return;

    // 2. Separar canciones normales y cancelar guardados pendientes de las `padOnly`
    const normalQueue = queue.filter((song) => !isPadOnlySong(song));
    for (const song of queue) {
      if (isPadOnlySong(song)) {
        void projectSaves.cancel(song.id);
      }
    }

    // 3. Quitar canciones sin secuencia de la lista y desmarcar las normales (siguen en la biblioteca)
    const idSet = new Set(queue.map((s) => s.id));
    const clearedNormalSongs: SongProject[] = [];
    const nextList = projectsRef.current.flatMap((p) => {
      if (!idSet.has(p.id)) return [p];
      if (isPadOnlySong(p)) return [];
      const updated: SongProject = { ...p, inSetlist: false, setlistOrder: undefined };
      clearedNormalSongs.push(updated);
      return [updated];
    });
    // Actualizamos `projectsRef` antes de limpiar `currentProject` para que `useAlwaysMountedSong` no remonte una `padOnly`.
    projectsRef.current = nextList;
    setProjects(nextList);
    if (!isDesktopApp) {
      for (const updated of clearedNormalSongs) {
        void projectSaves.saveNow(updated);
      }
    }

    cancelPendingActivation?.();
    onSetAutoMountSuppressed?.(true);
    setMissingNativeCache(false);
    setCurrentProject(null);

    // 4. Liberar caché en RAM y disco (omitir si la pista se está decodificando justo ahora)
    for (const song of normalQueue) {
      audioEngine.evictSongFromRamCache(song.id);
      if (isDesktopApp && !nativeAudioEngine.isProjectImporting(song.id)) {
        deleteProjectNativeCache(song.id).catch(logAsyncError('borrar la caché nativa de la canción'));
      }
    }

    // 4. En escritorio, Rust vacía el setlist en la biblioteca del disco (y borra las padOnly).
    if (isDesktopApp) {
      try {
        // Lo pendiente de las canciones normales se guarda antes: un guardado diferido posterior las volvería a marcar.
        await Promise.all(normalQueue.map((s) => projectSaves.flush(s.id)));
        await clearDesktopSetlist();
      } catch (err) {
        warnSetlistNotSaved('vaciar el setlist en la biblioteca')(err);
      }
    }

    showToast(
      `Sesión vaciada (${queue.length} ${queue.length === 1 ? 'canción quitada' : 'canciones quitadas'} del Setlist)`
    );
  };

  const handleReorderSetlist = (fromIndex: number, toIndex: number) => {
    const queue = [...setlistQueue];
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= queue.length || toIndex >= queue.length) {
      return;
    }
    const [moved] = queue.splice(fromIndex, 1);
    if (!moved) return;
    queue.splice(toIndex, 0, moved);

    const orderMap = new Map<string, number>();
    queue.forEach((item, idx) => orderMap.set(item.id, idx));

    const updatedSongs: SongProject[] = [];
    const nextList = projectsRef.current.map((p) => {
      const nextOrder = orderMap.get(p.id);
      if (nextOrder === undefined) return p;
      const updated = { ...p, setlistOrder: nextOrder };
      updatedSongs.push(updated);
      return updated;
    });
    projectsRef.current = nextList;
    setProjects(nextList);
    if (!isDesktopApp) {
      for (const updated of updatedSongs) {
        void projectSaves.saveNow(updated);
      }
    }
    // La canción montada tiene su propia copia (`currentProject`): si conserva el número de orden viejo, el siguiente
    // cambio de mezcla la guardaría con él y desordenaría el setlist.
    const mounted = currentProjectRef.current;
    const mountedOrder = mounted ? orderMap.get(mounted.id) : undefined;
    if (mounted && mountedOrder !== undefined && mounted.setlistOrder !== mountedOrder) {
      setCurrentProject({ ...mounted, setlistOrder: mountedOrder });
    }
    // En escritorio, una sola orden a Rust con el orden nuevo (antes se reescribía la biblioteca una vez por canción).
    if (isDesktopApp) {
      // Lo pendiente de esas canciones se guarda ANTES (un fader movido justo antes tiene un guardado diferido que
      // llevaría el orden viejo y lo dejaría así en esa canción).
      Promise.all(queue.map((item) => projectSaves.flush(item.id)))
        .then(() => reorderDesktopSetlist(queue.map((item) => item.id)))
        .catch(warnSetlistNotSaved('reordenar el setlist en la biblioteca'));
    }
  };

  // Live page: make a song the one that plays after the current one
  const handleSetAsNextSong = (projectId: string) => {
    const cur = setlistQueue.findIndex((s) => s.id === currentProjectRef.current?.id);
    const from = setlistQueue.findIndex((s) => s.id === projectId);
    if (from === -1 || from === cur) return;
    const to = cur === -1 ? 0 : from > cur ? cur + 1 : cur;
    if (from !== to) handleReorderSetlist(from, to);
    showToast(`"${setlistQueue[from].title}" sonará a continuación`);
  };

  const handleMoveInSetlist = (projectId: string, direction: 'up' | 'down') => {
    const idx = setlistQueue.findIndex((s) => s.id === projectId);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= setlistQueue.length) return;
    handleReorderSetlist(idx, targetIdx);
  };

  return {
    handleCreatePadSong,
    handleAddToSetlist,
    handleRemoveFromSetlist,
    handleClearSetlist,
    handleReorderSetlist,
    handleSetAsNextSong,
    handleMoveInSetlist,
  };
}
