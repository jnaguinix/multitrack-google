import { useCallback, useEffect, useRef, useState } from 'react';
import { nativeAudioEngine } from '../audio/nativeAudioEngine';
import type { SongProject } from '../types/project';

export interface NativeCacheProgress {
  percent: number;
  text: string;
}

interface Deps {
  currentProject: SongProject | null;
  isDesktopApp: boolean;
  showToast: (msg: string) => void;
}

/**
 * Estado de los avisos del motor nativo en la barra superior: dispositivo de audio desconectado y canción sin
 * caché PCM para este dispositivo (con el botón «Generar caché nativa»).
 */
export function useNativeCacheBanner({ currentProject, isDesktopApp, showToast }: Deps) {
  const [isDeviceDisconnected, setIsDeviceDisconnected] = useState(false);
  const [missingNativeCache, setMissingNativeCache] = useState(false);
  const [isGeneratingNativeCache, setIsGeneratingNativeCache] = useState(false);
  const [nativeCacheProgress, setNativeCacheProgress] = useState<NativeCacheProgress>({ percent: 0, text: '' });
  const currentProjectRef = useRef<SongProject | null>(currentProject);
  currentProjectRef.current = currentProject;
  const trackIdsKey = currentProject?.tracks.map((t) => t.id).join(',') ?? '';

  useEffect(() => {
    if (isDesktopApp) {
      nativeAudioEngine.setOnDeviceDisconnected((disconnected) => {
        setIsDeviceDisconnected(disconnected);
      });
    }
  }, [isDesktopApp]);

  useEffect(() => {
    if (!isDesktopApp || !currentProject || currentProject.tracks.length === 0) {
      setMissingNativeCache(false);
      return;
    }
    const projId = currentProject.id;
    let cancelled = false;

    const syncFromEngine = () => {
      if (cancelled) return;
      if (nativeAudioEngine.isProjectImporting(projId)) {
        setMissingNativeCache(false);
        return;
      }
      const ready = nativeAudioEngine.isNativeCacheReady(projId);
      const hasErr = Boolean(nativeAudioEngine.getLastCacheError(projId));
      if (hasErr || ready === false) {
        setMissingNativeCache(true);
      } else if (ready === true) {
        setMissingNativeCache(false);
      }
    };

    const unsubscribe = nativeAudioEngine.subscribeCache(syncFromEngine);
    syncFromEngine();

    if (!nativeAudioEngine.isProjectImporting(projId)) {
      nativeAudioEngine.checkProjectCacheStatus(currentProject).then(() => {
        if (!cancelled && !nativeAudioEngine.isProjectImporting(projId)) {
          // Leer siempre el último estado publicado (descarta respuestas obsoletas).
          syncFromEngine();
        }
      });
    }

    return () => {
      cancelled = true;
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject?.id, trackIdsKey, isDesktopApp]);

  /** Botón «Generar caché nativa» del aviso. */
  const generateMissingCache = useCallback(
    async (project: SongProject | null) => {
      if (!project) return;
      if (nativeAudioEngine.isProjectImporting(project.id)) {
        showToast(`"${project.title}": la caché ya se está generando.`);
        return;
      }
      setIsGeneratingNativeCache(true);
      setNativeCacheProgress({ percent: 5, text: 'Iniciando verificación...' });
      try {
        // Botón pulsado por el usuario: aquí sí se le puede pedir la carpeta si los archivos ya no están.
        const ok = await nativeAudioEngine.generateNativeCacheForProject(
          project,
          (percent, text) => {
            setNativeCacheProgress({ percent, text });
          },
          { askForFolder: true }
        );
        if (ok) {
          const latest = currentProjectRef.current;
          const sameSources =
            latest &&
            latest.id === project.id &&
            latest.tracks.length === project.tracks.length &&
            latest.tracks.every((t, i) => {
              const p = project.tracks[i];
              return t.id === p.id && (t.filePath ?? '') === (p.filePath ?? '');
            });
          if (sameSources && latest) {
            setMissingNativeCache(false);
            // Usar la versión vigente (`latest`) para no revertir mutes/faders cambiados durante la decodificación.
            await nativeAudioEngine.loadProject(latest);
            showToast(`Caché nativa lista para "${latest.title}".`);
          } else {
            await nativeAudioEngine.checkProjectCacheStatus(latest?.id === project.id ? latest : project);
            showToast(`Caché nativa lista para "${project.title}" (no se cambió la mezcla actual).`);
          }
        } else if (!nativeAudioEngine.getLastCacheError(project.id)) {
          showToast(`No se pudo generar la caché nativa para "${project.title}".`);
        }
      } catch (err: any) {
        console.error('[Banner] Error generando caché nativa:', err);
        showToast(`Error al generar caché nativa: ${err?.message || err}`);
      } finally {
        setIsGeneratingNativeCache(false);
      }
    },
    [showToast]
  );

  return {
    isDeviceDisconnected,
    missingNativeCache,
    setMissingNativeCache,
    isGeneratingNativeCache,
    setIsGeneratingNativeCache,
    nativeCacheProgress,
    setNativeCacheProgress,
    generateMissingCache,
  };
}
