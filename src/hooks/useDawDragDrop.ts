import React, { useCallback, useEffect, useRef } from 'react';
import { extractAudioFilesWithHandlesFromDataTransfer } from '../storage/sourceFiles';
import { extractAudioFilesFromDataTransfer } from '../utils/fileImportHelper';
import { OutputBus } from '../types/project';

/** Tiempo sin eventos `dragover` tras el cual se cierra la capa de arrastre si el sistema perdió `dragleave`. */
const DRAG_IDLE_TIMEOUT_MS = 1200;

interface UseDawDragDropDeps {
  setDragOverlayMode: (mode: 'files' | 'repertoire-song' | null) => void;
  handleAddToSetlist: (songId: string) => void;
  handleLoadProjectImmediately: (songId: string, autoPlay?: boolean) => void;
  isDesktopApp: boolean;
  handleImportNative: (
    source: { folderPath?: string; filePaths?: string[] },
    defaultBus?: OutputBus,
    importMode?: 'new-song' | 'current-song'
  ) => Promise<void>;
  handleInstantImportFiles: (
    fileList: FileList | File[],
    defaultBus?: OutputBus,
    importMode?: 'new-song' | 'current-song'
  ) => Promise<void>;
  showToast: (msg: string) => void;
}

export function useDawDragDrop({
  setDragOverlayMode,
  handleAddToSetlist,
  handleLoadProjectImmediately,
  isDesktopApp,
  handleImportNative,
  handleInstantImportFiles,
  showToast,
}: UseDawDragDropDeps) {
  const idleTimerRef = useRef<number | null>(null);
  const activeRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const clearOverlay = useCallback(() => {
    clearTimer();
    if (activeRef.current) {
      activeRef.current = false;
      setDragOverlayMode(null);
    }
  }, [clearTimer, setDragOverlayMode]);

  const touchOverlay = useCallback(
    (mode: 'files' | 'repertoire-song') => {
      activeRef.current = true;
      setDragOverlayMode(mode);
      clearTimer();
      idleTimerRef.current = window.setTimeout(() => {
        idleTimerRef.current = null;
        activeRef.current = false;
        setDragOverlayMode(null);
      }, DRAG_IDLE_TIMEOUT_MS);
    },
    [clearTimer, setDragOverlayMode]
  );

  // Red de seguridad en WebView2 / navegadores: `dragleave` suele no dispararse si el arrastre sale de la ventana,
  // se cancela con Escape, se cambia de app o el puntero vuelve a hacer clic fuera de un arrastre.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeRef.current) clearOverlay();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') clearOverlay();
    };
    window.addEventListener('dragend', clearOverlay);
    window.addEventListener('drop', clearOverlay);
    window.addEventListener('blur', clearOverlay);
    window.addEventListener('pointerdown', clearOverlay);
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimer();
      window.removeEventListener('dragend', clearOverlay);
      window.removeEventListener('drop', clearOverlay);
      window.removeEventListener('blur', clearOverlay);
      window.removeEventListener('pointerdown', clearOverlay);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearOverlay, clearTimer]);

  // Drag-and-Drop on DAW Workspace (Handles both Repertoire Song Drag & Audio File Drag)
  const handleDragOverDaw = (e: React.DragEvent) => {
    e.preventDefault();
    const types = Array.from(e.dataTransfer.types || []);
    if (
      types.includes('application/x-omnitracks-song-id') &&
      !types.includes('application/x-omnitracks-setlist-index')
    ) {
      touchOverlay('repertoire-song');
    } else if (types.includes('Files')) {
      touchOverlay('files');
    }
  };

  const handleDragLeaveDaw = (e: React.DragEvent) => {
    // Antes comparaba `currentTarget === target`: al salir desde cualquier elemento hijo (onda, botón, tarjeta),
    // nunca se cerraba y la capa quedaba bloqueada encima de la app.
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) {
      clearOverlay();
    }
  };

  const handleDropOnDaw = async (e: React.DragEvent) => {
    e.preventDefault();
    clearOverlay();

    const songId = e.dataTransfer.getData('application/x-omnitracks-song-id');
    if (songId) {
      handleAddToSetlist(songId);
      handleLoadProjectImmediately(songId, false);
      return;
    }

    // Start both extractors synchronously (DataTransfer is only valid during the event)
    const withHandles = extractAudioFilesWithHandlesFromDataTransfer(e.dataTransfer);
    const classic = extractAudioFilesFromDataTransfer(e.dataTransfer);
    const handleFiles = await withHandles;
    const audioFiles = handleFiles.length > 0 ? handleFiles : await classic;
    if (audioFiles.length > 0) {
      const hasPaths = audioFiles.some((f) => Boolean((f as any).path));
      if (isDesktopApp && hasPaths) {
        const filePaths = audioFiles.map((f) => (f as any).path as string).filter(Boolean);
        if (filePaths.length > 0) {
          handleImportNative({ filePaths }, 'main', 'new-song');
          return;
        }
      }
      handleInstantImportFiles(audioFiles, 'main', 'new-song');
    } else {
      showToast('No se encontraron archivos de audio compatibles (.wav, .mp3, .ogg, .flac, .m4a)');
    }
  };

  return {
    handleDragOverDaw,
    handleDragLeaveDaw,
    handleDropOnDaw,
  };
}
