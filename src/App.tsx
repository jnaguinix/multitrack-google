/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { audioEngine } from './audio/audioEngine';
import { nativeAudioEngine } from './audio/nativeAudioEngine';
import { useStudioShortcuts } from './hooks/useStudioShortcuts';
import { ActionToast, DeleteFromLibraryDialog, MissingFolderDialog } from './components/AppDialogs';
import { useOptimization } from './hooks/useOptimization';
import { useProjectActions } from './hooks/useProjectActions';
import { useSetlist } from './hooks/useSetlist';
import { useImportFlow } from './hooks/useImportFlow';
import { useMixerActions } from './hooks/useMixerActions';
import { useDawDragDrop } from './hooks/useDawDragDrop';
import { useToast } from './hooks/useToast';
import { useNativeCacheBanner } from './hooks/useNativeCacheBanner';
import { useSetlistCaching } from './hooks/useSetlistCaching';
import { useLoudnessAnalysis } from './hooks/useLoudnessAnalysis';
import { useOutputLevel } from './hooks/useOutputLevel';
import {
  applyMixLiftDb,
  captureMixLiftUndo,
  formatPlainDb,
  restoreMixLiftUndo,
  type MixLiftUndo,
} from './utils/outputLevelPolicy';
import { useProjectActivation } from './hooks/useProjectActivation';
import { useAlwaysMountedSong } from './hooks/useAlwaysMountedSong';
import { useProjectPersistence } from './hooks/useProjectPersistence';
import { useTrackInstruments } from './hooks/useTrackInstruments';
import { useSongEditing } from './hooks/useSongEditing';
import { useRelinkProject } from './hooks/useRelinkProject';
import { useLibraryDeletion } from './hooks/useLibraryDeletion';
import { usePadPacks } from './hooks/usePadPacks';
import { syncProjectSidecarNow } from './storage/projectDb';
import { projectSaves } from './storage/projectSaves';
import { SetlistTransitionMode, SongProject, TransportState } from './types/project';
import { SHOW_ARRANGER_VIEW, TopBar, WorkspaceView } from './components/TopBar';
import { TransportDeck } from './components/TransportDeck';
import { OutputsMonitorView } from './components/OutputsMonitorView';
import { SetlistHeaderActions, SetlistPageView } from './components/SetlistPageView';
import { LiveSetView } from './components/LiveSetView';
import { TimelineArranger } from './components/TimelineArranger';
import { MixerHeaderActions, MultitrackMixer } from './components/MultitrackMixer';
import { LibraryView } from './components/LibraryView';
import { ConfirmSongActionModal } from './components/modals/ConfirmSongActionModal';
import { OutputLevelDialog } from './components/modals/OutputLevelDialog';
import { SectionEditorModal } from './components/modals/SectionEditorModal';
import { SongFingerprintPromptModal } from './components/modals/SongFingerprintPromptModal';
import { StemImporterModal } from './components/modals/StemImporterModal';
import {
  ImportWizardModal,
  type ImportWizardMode,
  type WizardFile,
  type WizardMeta,
  type WizardResult,
} from './components/modals/ImportWizardModal';
import { DeviceDisconnectedBanner, LibraryLoadErrorBanner, MissingCacheBanner } from './components/app/StatusBanners';
import { DebugBadge } from './components/app/DebugBadge';
import { ArrangerEmpty, DropOverlay, MixerEmpty } from './components/app/WorkspacePlaceholders';
import { DockedMixerDialog, type MixerHandlers } from './components/app/DockedMixerDialog';
import { EditTracksWizard, TrackInstrumentPicker } from './components/app/TrackEditDialogs';
import { FingerprintCandidate } from './audio/fingerprint';

const DesktopRemoteBridge = (import.meta.env.VITE_OMNITRACKS_DESKTOP === '1' || import.meta.env.DEV)
  ? React.lazy(() => import('../desktop/frontend/RemoteConnectionBridge'))
  : null;

const DesktopAudioSettings = (import.meta.env.VITE_OMNITRACKS_DESKTOP === '1' || import.meta.env.DEV)
  ? React.lazy(() => import('../desktop/frontend/DesktopAudioSettings'))
  : null;

const INITIAL_TRANSPORT: TransportState = {
  isPlaying: false,
  currentTimeSec: 0,
  totalDurationSec: 0,
  currentBar: 1,
  currentBeat: 1,
  beatProgress: 0,
  activeSectionId: null,
  queuedSectionId: null,
  queuedTargetBar: null,
  countdownBeats: 0,
  isVamping: false,
  lastCueMessage: null,
  isMountingSong: false,
  mountingProgressText: null,
};

function getInitialViewFromHash(): WorkspaceView {
  const hash = window.location.hash.replace('#', '').toLowerCase();
  if (
    hash === 'setlist' ||
    hash === 'live' ||
    (SHOW_ARRANGER_VIEW && hash === 'arranger') ||
    hash === 'mixer' ||
    hash === 'library'
  ) {
    return hash;
  }
  return 'setlist';
}

export default function App() {
  useEffect(() => {
    document.documentElement.classList.add('dark');
  }, []);

  const [activeView, setActiveView] = useState<WorkspaceView>(getInitialViewFromHash);
  // En vivo: los saltos de sección arrancan bloqueados y se vuelven a bloquear al salir de la página.
  const [liveJumpsEnabled, setLiveJumpsEnabled] = useState(false);
  const liveJumpsLockedRef = useRef(true);
  liveJumpsLockedRef.current = activeView === 'live' && !liveJumpsEnabled;
  useEffect(() => {
    if (activeView !== 'live') setLiveJumpsEnabled(false);
  }, [activeView]);
  const [isDockedMixerOpen, setIsDockedMixerOpen] = useState<boolean>(false);
  const [projects, setProjects] = useState<SongProject[]>([]);
  const [currentProject, setCurrentProject] = useState<SongProject | null>(null);
  const [remoteTriggerHost, setRemoteTriggerHost] = useState<HTMLSpanElement | null>(null);
  const [audioTriggerHost, setAudioTriggerHost] = useState<HTMLSpanElement | null>(null);
  const [transport, setTransport] = useState<TransportState>(INITIAL_TRANSPORT);
  // Default transition mode is 'cue-next' (mounts at 00:00 in pause) so songs never start playing on their own unexpectedly
  const [setlistTransitionMode, setSetlistTransitionMode] =
    useState<SetlistTransitionMode>('cue-next');
  const [confirmSongCandidate, setConfirmSongCandidate] = useState<SongProject | null>(
    null
  );

  const [missingFolderSong, setMissingFolderSong] = useState<SongProject | null>(null);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [importWizard, setImportWizard] = useState<{
    mode: ImportWizardMode;
    initialMeta: WizardMeta;
    files: WizardFile[];
    resolve: (result: WizardResult | null) => void;
  } | null>(null);
  const requestImportWizard = useCallback(
    (request: { mode: ImportWizardMode; initialMeta: WizardMeta; files: WizardFile[] }) =>
      new Promise<WizardResult | null>((resolve) => setImportWizard({ ...request, resolve })),
    []
  );
  const [importStatusText, setImportStatusText] = useState<string | null>(null);
  const [fingerprintPrompt, setFingerprintPrompt] = useState<{
    candidates: FingerprintCandidate[];
    incomingTrackCount: number;
    sourceLabel: string;
    resolve: (choice: SongProject | null | 'cancel') => void;
  } | null>(null);
  const [dragOverlayMode, setDragOverlayMode] = useState<'files' | 'repertoire-song' | null>(
    null
  );
  const [isSectionEditorOpen, setIsSectionEditorOpen] = useState(false);
  const [isEditTracksOpen, setIsEditTracksOpen] = useState(false);
  const [instrumentPickerTrackId, setInstrumentPickerTrackId] = useState<string | null>(null);
  const { toastMessage, showToast } = useToast();

  const currentProjectRef = useRef<SongProject | null>(currentProject);
  currentProjectRef.current = currentProject;
  const projectsRef = useRef<SongProject[]>([]);
  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  const isDesktopApp = typeof window !== 'undefined' && Boolean((window as any).__TAURI__);
  const { outputLevelSettings, isRecalculating, recalculateSetlist, recalculateSong, updateOutputLevel } = useOutputLevel(
    currentProject,
    transport.isPlaying
  );
  const [isOutputLevelOpen, setIsOutputLevelOpen] = useState(false);
  const {
    isDeviceDisconnected,
    missingNativeCache,
    setMissingNativeCache,
    isGeneratingNativeCache,
    setIsGeneratingNativeCache,
    nativeCacheProgress,
    setNativeCacheProgress,
    generateMissingCache,
  } = useNativeCacheBanner({ currentProject, isDesktopApp, showToast });

  // Persistir nuevas rutas cuando «Generar caché nativa» reubica una carpeta para no perderlas al reiniciar.
  useEffect(() => {
    if (!isDesktopApp) return;
    nativeAudioEngine.setOnTracksRelinked((projectId, folderPath, pathsByTrackId) => {
      const target = projectsRef.current.find((p) => p.id === projectId);
      if (!target) return;
      const updatedTracks = target.tracks.map((t) => {
        const next = pathsByTrackId.get(t.id);
        return next ? { ...t, filePath: next.filePath, fileName: next.fileName } : t;
      });
      const updatedProj: SongProject = {
        ...target,
        folderPath,
        tracks: updatedTracks,
        updatedAt: Date.now(),
      };
      const nextList = projectsRef.current.map((p) => (p.id === projectId ? updatedProj : p));
      projectsRef.current = nextList;
      setProjects(nextList);
      if (currentProjectRef.current?.id === projectId) {
        currentProjectRef.current = updatedProj;
        setCurrentProject(updatedProj);
      }
      void projectSaves.saveNow(updatedProj);
    });
    return () => nativeAudioEngine.setOnTracksRelinked(null);
  }, [isDesktopApp, projectsRef, currentProjectRef, setProjects, setCurrentProject]);

  // Derived ordered Setlist Queue
  const setlistQueue = useMemo(() => {
    return projects
      .filter((p) => p.inSetlist)
      .sort((a, b) => (a.setlistOrder ?? Number.MAX_SAFE_INTEGER) - (b.setlistOrder ?? Number.MAX_SAFE_INTEGER));
  }, [projects]);
  const [isClearSetlistConfirmOpen, setIsClearSetlistConfirmOpen] = useState(false);
  // Si el usuario vació el setlist o quitó la última canción, no remontar otra de la biblioteca (ni al reabrir).
  const [isAutoMountSuppressed, setIsAutoMountSuppressed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('omnitracks.setlist.cleared') === '1';
    } catch (err) {
      console.warn('[Setlist] No se pudo leer el estado de setlist vacío:', err);
      return false;
    }
  });
  const setAutoMountSuppressed = useCallback((suppressed: boolean) => {
    setIsAutoMountSuppressed(suppressed);
    try {
      if (suppressed) window.localStorage.setItem('omnitracks.setlist.cleared', '1');
      else window.localStorage.removeItem('omnitracks.setlist.cleared');
    } catch (err) {
      console.warn('[Setlist] No se pudo guardar el estado de setlist vacío:', err);
    }
  }, []);

  const {
    activateProject,
    cancelPendingActivation,
    activationCountRef,
    isActivatingProject,
    handleNextSetlistSong,
    handlePrevSetlistSong,
  } =
    useProjectActivation({
      currentProjectRef,
      projectsRef,
      setCurrentProject,
      setProjects,
      setlistQueue,
      setlistTransitionMode,
      isDesktopApp,
      showToast,
    });

  // Si el setlist vuelve a tener canciones, permitir el montaje automático de nuevo.
  useEffect(() => {
    if (setlistQueue.length > 0 && isAutoMountSuppressed) {
      setAutoMountSuppressed(false);
    }
  }, [setlistQueue.length, isAutoMountSuppressed, setAutoMountSuppressed]);

  // El DAW monta una canción al abrir, al importar la primera o al borrar la actual, salvo si se vació el setlist.
  useAlwaysMountedSong({
    projects,
    currentProject,
    setlistQueue,
    busy: isActivatingProject || importStatusText !== null || importWizard !== null,
    suppressed: isAutoMountSuppressed,
    activateProject,
  });

  const ramCacheVersion = useSetlistCaching({
    setlistQueue,
    currentProjectId: currentProject?.id,
    isActivatingProject,
    isDesktopApp,
  });

  useLoudnessAnalysis({
    isDesktopApp,
    setlistKey: setlistQueue.map((s) => s.id).join('|'),
    setProjects,
    setCurrentProject,
  });

  // Surface engine notices (play blocked, still loading...) instead of failing silently
  useEffect(() => {
    audioEngine.setOnNotice(showToast);
    return () => audioEngine.setOnNotice(null);
  }, [showToast]);

  // The manual "Optimizar" button and the automatic background cache are ONE job:
  // pressing the button while the song is already being prepared just shows its progress.
  const { handleStartOptimizeProject } = useOptimization({
    showToast,
    currentProjectRef,
    setIsGeneratingNativeCache,
    setNativeCacheProgress,
    setMissingNativeCache,
  });

  const handleRelinkProject = useRelinkProject({
    isDesktopApp,
    currentProjectRef,
    setProjects,
    setCurrentProject,
    showToast,
  });

  // Estado de transporte del motor (ya limitado a ~20 fps por audioEngine)
  useEffect(() => {
    const unsubscribe = audioEngine.subscribe((newTransport) => {
      setTransport(newTransport);
    });

    return unsubscribe;
  }, []);

  const { updateCurrentProject, libraryLoadError, libraryLoading, retryLoadLibrary } = useProjectPersistence({
    projects,
    projectsRef,
    currentProjectRef,
    setProjects,
    setCurrentProject,
    showToast,
  });

  const { handleSaveTrackMapping, handleChangeTrackInstrument } = useTrackInstruments({
    currentProjectRef,
    updateCurrentProject,
    showToast,
  });

  // Atajos globales de teclado (Espacio, V, 1-9)
  useStudioShortcuts(currentProjectRef, liveJumpsLockedRef);

  const handleSelectView = (view: WorkspaceView) => {
    setActiveView(view);
    window.history.replaceState(null, '', `#${view}`);
  };

  const { handleUpdateSongNotes, handleSetSongTransition, handleAddSectionTemplate, handleAddMarkerAtPlayhead } =
    useSongEditing({
      currentProject,
      currentProjectRef,
      projectsRef,
      transport,
      setProjects,
      setCurrentProject,
      updateCurrentProject,
      showToast,
    });

  // Historial de «Deshacer» para la subida proporcional de faders (por canción).
  const [mixLiftUndoMap, setMixLiftUndoMap] = useState<Record<string, MixLiftUndo>>({});

  // Sube proporcionalmente los faders de música de una canción (hasta −6 dB) desde «Emparejar volumen».
  const handleBoostSongMix = useCallback(
    (songId: string, liftDb: number) => {
      if (currentProjectRef.current?.id === songId) {
        if (transport.isPlaying) {
          showToast('Pausa la canción antes de subir los faders.');
          return;
        }
        const prev = currentProjectRef.current;
        const undo = captureMixLiftUndo(prev, liftDb);
        setMixLiftUndoMap((m) => ({ ...m, [songId]: undo }));
        updateCurrentProject((p) => applyMixLiftDb(p, liftDb));
      } else {
        const existing = projectsRef.current.find((p) => p.id === songId);
        if (!existing) return;
        const next = applyMixLiftDb(existing, liftDb);
        if (next === existing) return;
        const undo = captureMixLiftUndo(existing, liftDb);
        setMixLiftUndoMap((m) => ({ ...m, [songId]: undo }));
        setProjects((list) => {
          const updated = list.map((p) => (p.id === songId ? next : p));
          projectsRef.current = updated;
          return updated;
        });
        void projectSaves.saveNow(next).then(() => recalculateSong(songId));
      }
      showToast(`Mezcla subida ${formatPlainDb(liftDb, { signed: true })} (Click, Guía, Int. y mute intactos).`);
    },
    [transport.isPlaying, updateCurrentProject, showToast, recalculateSong]
  );

  // Restaura exactamente los faders guardados antes de la última subida proporcional de esa canción.
  const handleUndoBoostSongMix = useCallback(
    (songId: string) => {
      const undo = mixLiftUndoMap[songId];
      if (!undo) return;
      if (currentProjectRef.current?.id === songId) {
        if (transport.isPlaying) {
          showToast('Pausa la canción antes de deshacer.');
          return;
        }
        updateCurrentProject((p) => restoreMixLiftUndo(p, undo));
      } else {
        const existing = projectsRef.current.find((p) => p.id === songId);
        if (!existing) return;
        const next = restoreMixLiftUndo(existing, undo);
        setProjects((list) => {
          const updated = list.map((p) => (p.id === songId ? next : p));
          projectsRef.current = updated;
          return updated;
        });
        void projectSaves.saveNow(next).then(() => recalculateSong(songId));
      }
      setMixLiftUndoMap((m) => {
        const copy = { ...m };
        delete copy[songId];
        return copy;
      });
      showToast('Faders devueltos a como estaban antes de subir la mezcla.');
    },
    [mixLiftUndoMap, transport.isPlaying, updateCurrentProject, showToast, recalculateSong]
  );

  const { handleInstantImportFiles, handleImportNative } = useImportFlow({
    projects,
    projectsRef,
    currentProjectRef,
    setProjects,
    setCurrentProject,
    showToast,
    setImportStatusText,
    setFingerprintPrompt,
    setMissingNativeCache,
    requestImportWizard,
  });

  const {
    handlePlayPause,
    handleStop,
    handleToggleVamp,
    handleJumpSection,
    handleCancelQueuedJump,
    handleSeekSeconds,
    handleChangeBpm,
    handleChangePitch,
    handleChangeQuantize,
    handleToggleClick,
    handleChangeKeySignature,
    handleChangeBeatsPerBar,
    handleChangeClickSubdivision,
    handleTogglePad,
    handleChangePadGain,
    handleTogglePadMonitor,
    handleChangePadHarmony,
    handleChangePadStyle,
    handleChangePadPack,
    handleToggleTrackMute,
    handleToggleTrackSolo,
    handleToggleTrackMonitor,
    handleToggleTrackMonitorOnly,
    handleChangeMonitorGain,
    handleChangeTrackCueGain,
    handleToggleTrackCueMute,
    handleChangeTrackGain,
    handleChangeTrackPan,
    handleDeleteTrack,
    handleResetMixer,
    handleSaveSections,
  } = useMixerActions({
    audioEngine,
    updateCurrentProject,
    showToast,
    syncProjectSidecarNow,
  });

  const { padPacks, isImportingPack, importPackFromFolder, removePack } = usePadPacks();

  const handleDeletePadPack = async (packId: string) => {
    await removePack(packId);
    const affected = projectsRef.current.filter((p) => p.padPackId === packId);
    if (affected.length === 0) return;
    if (currentProjectRef.current?.padPackId === packId) {
      handleChangePadPack(null);
    }
    const now = Date.now();
    const otherAffected = affected.filter((p) => p.id !== currentProjectRef.current?.id);
    if (otherAffected.length > 0) {
      const updatedOthers = new Map(
        otherAffected.map((p) => [p.id, { ...p, padPackId: null, updatedAt: now }])
      );
      setProjects((prev) => prev.map((p) => updatedOthers.get(p.id) ?? p));
      updatedOthers.forEach((proj) => void projectSaves.saveNow(proj));
    }
  };

  // Las mismas acciones de consola para Mezcla, el Setlist y la consola flotante del Arreglo.
  const mixerHandlers: MixerHandlers = {
    onToggleTrackMute: handleToggleTrackMute,
    onToggleTrackSolo: handleToggleTrackSolo,
    onChangeTrackGain: handleChangeTrackGain,
    onChangeTrackPan: handleChangeTrackPan,
    onChangeClickGain: (gain) => updateCurrentProject((p) => ({ ...p, clickGain: gain })),
    onToggleClick: handleToggleClick,
    onChangeMasterGain: (gain) => updateCurrentProject((p) => ({ ...p, masterGain: gain })),
    onResetMixer: handleResetMixer,
    onToggleTrackMonitor: handleToggleTrackMonitor,
    onToggleTrackMonitorOnly: handleToggleTrackMonitorOnly,
    onChangeMonitorGain: handleChangeMonitorGain,
    onChangeTrackCueGain: handleChangeTrackCueGain,
    onToggleTrackCueMute: handleToggleTrackCueMute,
    onTogglePad: handleTogglePad,
    onChangePadGain: handleChangePadGain,
    onTogglePadMonitor: handleTogglePadMonitor,
    onPickInstrument: setInstrumentPickerTrackId,
  };

  const { songToDeleteFromLibrary, setSongToDeleteFromLibrary, confirmDeleteFromLibrary } = useLibraryDeletion({
    projects,
    currentProject,
    currentProjectRef,
    transport,
    isDesktopApp,
    setProjects,
    setCurrentProject,
    showToast,
    cancelPendingActivation,
  });

  const {
    handleLoadProjectImmediately,
    handleUpdateSongMetadata,
    handleDeleteProject,
    handleExportJson,
  } = useProjectActions({
    projects,
    projectsRef,
    currentProject,
    currentProjectRef,
    setProjects,
    setCurrentProject,
    showToast,
    activateProject,
    activeView,
    handleSelectView,
    setSongToDeleteFromLibrary,
  });

  const {
    handleCreatePadSong,
    handleAddToSetlist,
    handleRemoveFromSetlist,
    handleClearSetlist,
    handleReorderSetlist,
    handleSetAsNextSong,
    handleMoveInSetlist,
  } = useSetlist({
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
    onSetAutoMountSuppressed: setAutoMountSuppressed,
    cancelPendingActivation,
  });

  const {
    handleDragOverDaw,
    handleDragLeaveDaw,
    handleDropOnDaw,
  } = useDawDragDrop({
    setDragOverlayMode,
    handleAddToSetlist,
    handleLoadProjectImmediately,
    isDesktopApp,
    handleImportNative,
    handleInstantImportFiles,
    showToast,
  });

  const transportProject = activeView === 'live' ? null : currentProject;
  const remoteTriggerRef = DesktopRemoteBridge && (window.location.origin === 'https://tauri.localhost' || import.meta.env.DEV)
    ? setRemoteTriggerHost : undefined;
  const audioTriggerRef = DesktopAudioSettings && (window.location.origin === 'https://tauri.localhost' || import.meta.env.DEV)
    ? setAudioTriggerHost : undefined;

  return (
    <div className="app-shell min-h-screen h-dvh flex flex-col bg-studio-ground text-neutral-100 overflow-hidden relative">
      {/* Top Navigation Bar */}
      <TopBar
        activeView={activeView}
        setlistCount={setlistQueue.length}
        remoteTriggerRef={remoteTriggerRef}
        audioTriggerRef={audioTriggerRef}
        onSelectView={handleSelectView}
        onOpenImportModal={() => setIsImportModalOpen(true)}
      />

      {libraryLoadError && (
        <LibraryLoadErrorBanner message={libraryLoadError} isRetrying={libraryLoading} onRetry={() => void retryLoadLibrary()} />
      )}

      {isDeviceDisconnected && <DeviceDisconnectedBanner currentTimeSec={transport.currentTimeSec} />}

      {missingNativeCache && (
        <MissingCacheBanner
          project={currentProject}
          isGenerating={isGeneratingNativeCache}
          progress={nativeCacheProgress}
          onGenerate={() => void generateMissingCache(currentProject)}
        />
      )}

      {/* Studio Transport Deck (Shown when a song is loaded; the Live page has its own) */}
      {transportProject && (
        <TransportDeck
          project={transportProject}
          transport={transport}
          setlistQueue={setlistQueue}
          setlistTransitionMode={setlistTransitionMode}
          importStatusText={importStatusText}
          onPlayPause={handlePlayPause}
          onStop={handleStop}
          onToggleVamp={handleToggleVamp}
          onPrevSetlistSong={handlePrevSetlistSong}
          onNextSetlistSong={() => handleNextSetlistSong(false)}
          onChangeSetlistTransitionMode={setSetlistTransitionMode}
          onChangeBpm={handleChangeBpm}
          onChangePitch={handleChangePitch}
          onChangeQuantize={handleChangeQuantize}
          onToggleClick={handleToggleClick}
          onAddMarkerAtPlayhead={handleAddMarkerAtPlayhead}
          onOpenSectionEditor={() => setIsSectionEditorOpen(true)}
          onCancelQueuedJump={handleCancelQueuedJump}
          compactActions={
            activeView === 'mixer' ? (
              <MixerHeaderActions
                project={transportProject}
                outputLevelSettings={outputLevelSettings}
                onOpenOutputLevel={() => setIsOutputLevelOpen(true)}
                onEditTracks={() => setIsEditTracksOpen(true)}
                onResetMixer={mixerHandlers.onResetMixer}
              />
            ) : activeView === 'setlist' ? (
              <SetlistHeaderActions
                hasSongs={setlistQueue.length > 0}
                project={transportProject}
                onChangePitch={handleChangePitch}
                onRequestClear={() => setIsClearSetlistConfirmOpen(true)}
                outputLevelSettings={outputLevelSettings}
                onOpenOutputLevel={() => setIsOutputLevelOpen(true)}
              />
            ) : undefined
          }
        />
      )}

      {/* Main Body: Active Workspace */}
      <div className="relative flex-1 flex overflow-hidden min-h-0">

        {/* Active Workspace Drop Zone */}
        <div
          onDragOver={handleDragOverDaw}
          onDragLeave={handleDragLeaveDaw}
          onDrop={handleDropOnDaw}
          className="lt-workspace flex-1 flex flex-col overflow-hidden relative"
        >
          {/* Visual Drop Overlay when dragging a Repertoire Song or Audio Files */}
          {dragOverlayMode && <DropOverlay mode={dragOverlayMode} />}

          {/* 1. DEDICATED SETLIST PAGE VIEW */}
          {activeView === 'setlist' && (
            <SetlistPageView
              project={currentProject}
              allProjects={projects}
              setlistQueue={setlistQueue}
              transport={transport}
              ramCacheVersion={ramCacheVersion}
              setlistTransitionMode={setlistTransitionMode}
              onUpdateSongNotes={handleUpdateSongNotes}
              onSetSongTransition={handleSetSongTransition}
              onAddSectionTemplate={handleAddSectionTemplate}
              outputLevelSettings={outputLevelSettings}
              onOpenOutputLevel={() => setIsOutputLevelOpen(true)}
              showClearConfirm={isClearSetlistConfirmOpen}
              onSetShowClearConfirm={setIsClearSetlistConfirmOpen}
              onPlayPause={handlePlayPause}
              onStop={handleStop}
              onToggleVamp={handleToggleVamp}
              onLoadAndPlaySong={(songId, autoPlay) =>
                handleLoadProjectImmediately(songId, autoPlay)
              }
              onRequestSongAction={(song) => setConfirmSongCandidate(song)}
              onAddToSetlist={handleAddToSetlist}
              onRemoveFromSetlist={handleRemoveFromSetlist}
              onClearSetlist={handleClearSetlist}
              onMoveInSetlist={handleMoveInSetlist}
              onReorderSetlist={handleReorderSetlist}
              onOptimizeProject={handleStartOptimizeProject}
              onChangeSetlistTransitionMode={setSetlistTransitionMode}
              onChangeQuantize={handleChangeQuantize}
              onChangePitch={handleChangePitch}
              onChangeBpm={handleChangeBpm}
              onChangeKeySignature={handleChangeKeySignature}
              onChangeBeatsPerBar={handleChangeBeatsPerBar}
              onChangeClickSubdivision={handleChangeClickSubdivision}
              onChangePadHarmony={handleChangePadHarmony}
              onChangePadStyle={handleChangePadStyle}
              onCreatePadSong={handleCreatePadSong}
              padPacks={padPacks}
              isImportingPack={isImportingPack}
              onChangePadPack={handleChangePadPack}
              onImportPadPack={importPackFromFolder}
              onDeletePadPack={handleDeletePadPack}
              onSeekSeconds={handleSeekSeconds}
              onJumpSection={handleJumpSection}
              onCancelQueuedJump={handleCancelQueuedJump}
              onAddMarkerAtPlayhead={handleAddMarkerAtPlayhead}
              onOpenSectionEditor={() => setIsSectionEditorOpen(true)}
              onEditTracks={() => setIsEditTracksOpen(true)}
              onQuickImportNewSongFiles={(files) =>
                handleInstantImportFiles(files, 'main', 'new-song')
              }
              onQuickImportNativeFolder={(folder) =>
                handleImportNative({ folderPath: folder }, 'main', 'new-song')
              }
              onQuickImportNativeFiles={(paths) =>
                handleImportNative({ filePaths: paths }, 'main', 'new-song')
              }
              {...mixerHandlers}
            />
          )}

          {/* LIVE SET: performance page */}
          {activeView === 'live' && (
            <LiveSetView
              project={currentProject}
              transport={transport}
              padPacks={padPacks}
              setlistQueue={setlistQueue}
              setlistTransitionMode={setlistTransitionMode}
              onPlayPause={handlePlayPause}
              onStop={handleStop}
              onPrevSong={handlePrevSetlistSong}
              onNextSong={() => handleNextSetlistSong(false)}
              onLoadSong={(songId) => handleLoadProjectImmediately(songId, false)}
              onSetAsNext={handleSetAsNextSong}
              onJumpSection={handleJumpSection}
              onCancelQueuedJump={handleCancelQueuedJump}
              onToggleVamp={handleToggleVamp}
              onChangeQuantize={handleChangeQuantize}
              jumpsEnabled={liveJumpsEnabled}
              onToggleJumps={setLiveJumpsEnabled}
              onChangeTransitionMode={setSetlistTransitionMode}
              onGoToSetlist={() => handleSelectView('setlist')}
              outputLevelSettings={outputLevelSettings}
              onOpenOutputLevel={() => setIsOutputLevelOpen(true)}
            />
          )}

          {/* 2. ARRANGER (DAW) VIEW */}
          {activeView === 'arranger' &&
            (currentProject ? (
              <div className="flex-1 flex flex-col overflow-hidden">
                <TimelineArranger
                  project={currentProject}
                  transport={transport}
                  isDarkMode={true}
                  isDockedMixerOpen={isDockedMixerOpen}
                  onToggleDockedMixer={() => setIsDockedMixerOpen((prev) => !prev)}
                  onJumpSection={handleJumpSection}
                  onSeekSeconds={handleSeekSeconds}
                  onToggleTrackMute={handleToggleTrackMute}
                  onToggleTrackSolo={handleToggleTrackSolo}
                  onChangeTrackGain={handleChangeTrackGain}
                  onChangeTrackPan={handleChangeTrackPan}
                  onDeleteTrack={handleDeleteTrack}
                  onAddStemsToCurrentSong={(files) =>
                    handleInstantImportFiles(files, 'main', 'current-song')
                  }
                  onAddNativeStemsToCurrentSong={(paths) =>
                    handleImportNative({ filePaths: paths }, 'main', 'current-song')
                  }
                  onAddMarkerAtPlayhead={handleAddMarkerAtPlayhead}
                  onOpenImportModal={() => setIsImportModalOpen(true)}
                  onOpenSectionEditor={() => setIsSectionEditorOpen(true)}
                  onEditTracks={() => setIsEditTracksOpen(true)}
                  onPickInstrument={setInstrumentPickerTrackId}
                />

                {isDockedMixerOpen && (
                  <DockedMixerDialog
                    project={currentProject}
                    transport={transport}
                    mixer={mixerHandlers}
                    onClose={() => setIsDockedMixerOpen(false)}
                  />
                )}
              </div>
            ) : (
              <ArrangerEmpty onGoToSetlist={() => handleSelectView('setlist')} onOpenImport={() => setIsImportModalOpen(true)} />
            ))}

          {/* 3. FULL MIXER VIEW */}
          {activeView === 'mixer' &&
            (currentProject ? (
              <MultitrackMixer
                project={currentProject}
                transport={transport}
                docked={false}
                hideTopBar
                {...mixerHandlers}
                onEditTracks={() => setIsEditTracksOpen(true)}
                onSeekSeconds={handleSeekSeconds}
                onJumpSection={handleJumpSection}
                outputLevelSettings={outputLevelSettings}
                onOpenOutputLevel={() => setIsOutputLevelOpen(true)}
              />
            ) : (
              <MixerEmpty onGoToSetlist={() => handleSelectView('setlist')} />
            ))}

          {/* 4b. OUTPUTS MONITOR VIEW */}
          {activeView === 'outputs' && (
            <OutputsMonitorView
              project={currentProject}
              transport={transport}
              outputLevelSettings={outputLevelSettings}
              onOpenAudioSettings={() => {
                const btn = audioTriggerHost?.querySelector('button');
                btn?.click();
              }}
            />
          )}

          {/* 5. LIBRARY VIEW */}
          {activeView === 'library' && (
            <LibraryView
              projects={projects}
              currentProjectId={currentProject?.id || null}
              onSelectProject={(projectId) => {
                const found = projects.find((p) => p.id === projectId);
                if (found) setConfirmSongCandidate(found);
              }}
              onAddToSetlist={handleAddToSetlist}
              onRemoveFromSetlist={handleRemoveFromSetlist}
              onDeleteProject={handleDeleteProject}
              onExportJson={handleExportJson}
              onOptimizeProject={handleStartOptimizeProject}
              onRelinkProject={handleRelinkProject}
              onUpdateSongMetadata={handleUpdateSongMetadata}
            />
          )}
        </div>
      </div>

      {/* Repertoire Click Confirmation Modal */}
      <ConfirmSongActionModal
        song={confirmSongCandidate}
        currentSongId={currentProject?.id || null}
        isInSetlist={
          confirmSongCandidate
            ? setlistQueue.some((s) => s.id === confirmSongCandidate.id)
            : false
        }
        onClose={() => setConfirmSongCandidate(null)}
        onConfirmLoadInDaw={(songId) => {
          handleAddToSetlist(songId);
          handleLoadProjectImmediately(songId, false);
        }}
        onConfirmAddToSetlist={(songId) => handleAddToSetlist(songId)}
        onConfirmRemoveFromSetlist={(songId) => handleRemoveFromSetlist(songId)}
      />

      {/* Song Fingerprint Ambiguity / Confirmation Modal */}
      {fingerprintPrompt && (
        <SongFingerprintPromptModal
          candidates={fingerprintPrompt.candidates}
          incomingTrackCount={fingerprintPrompt.incomingTrackCount}
          sourceLabel={fingerprintPrompt.sourceLabel}
          onConfirmMatch={(chosenSong) => {
            const cb = fingerprintPrompt.resolve;
            setFingerprintPrompt(null);
            cb(chosenSong);
          }}
          onImportAsNew={() => {
            const cb = fingerprintPrompt.resolve;
            setFingerprintPrompt(null);
            cb(null);
          }}
          onCancel={() => {
            const cb = fingerprintPrompt.resolve;
            setFingerprintPrompt(null);
            cb('cancel');
          }}
        />
      )}

      {instrumentPickerTrackId && currentProject && (
        <TrackInstrumentPicker
          project={currentProject}
          trackId={instrumentPickerTrackId}
          onPick={(trackId, instrumentId) => {
            setInstrumentPickerTrackId(null);
            handleChangeTrackInstrument(trackId, instrumentId);
          }}
          onClose={() => setInstrumentPickerTrackId(null)}
        />
      )}

      {isEditTracksOpen && currentProject && (
        <EditTracksWizard
          project={currentProject}
          onConfirm={(result) => {
            setIsEditTracksOpen(false);
            handleSaveTrackMapping(result);
          }}
          onCancel={() => setIsEditTracksOpen(false)}
        />
      )}

      {importWizard && (
        <ImportWizardModal
          mode={importWizard.mode}
          initialMeta={importWizard.initialMeta}
          files={importWizard.files}
          onConfirm={(result) => {
            const done = importWizard.resolve;
            setImportWizard(null);
            done(result);
          }}
          onCancel={() => {
            const done = importWizard.resolve;
            setImportWizard(null);
            done(null);
          }}
        />
      )}

      {/* Stem Importer Modal */}
      <StemImporterModal
        isOpen={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        onImportFiles={(files, defaultBus, importMode) =>
          handleInstantImportFiles(files, defaultBus, importMode)
        }
        onImportNativeFolder={(folder, defaultBus, importMode) =>
          handleImportNative({ folderPath: folder }, defaultBus, importMode)
        }
        onImportNativeFiles={(paths, defaultBus, importMode) =>
          handleImportNative({ filePaths: paths }, defaultBus, importMode)
        }
      />

      {/* Time-Based (MM:SS) Section Editor Modal */}
      {isSectionEditorOpen && currentProject && (
        <SectionEditorModal
          isOpen={isSectionEditorOpen}
          project={currentProject}
          currentTimeSec={transport.currentTimeSec}
          totalDurationSec={transport.totalDurationSec}
          onClose={() => setIsSectionEditorOpen(false)}
          onSaveSections={handleSaveSections}
        />
      )}

      {/* Delete From Library Confirmation Modal */}
      {songToDeleteFromLibrary && (
        <DeleteFromLibraryDialog
          song={songToDeleteFromLibrary}
          onCancel={() => setSongToDeleteFromLibrary(null)}
          onConfirm={confirmDeleteFromLibrary}
        />
      )}

      {/* Missing Folder Notice Modal */}
      {missingFolderSong && (
        <MissingFolderDialog
          song={missingFolderSong}
          onCancel={() => setMissingFolderSong(null)}
          onRelink={(target) => {
            setMissingFolderSong(null);
            handleRelinkProject(target);
          }}
        />
      )}

      {DesktopRemoteBridge && remoteTriggerRef && (
        <React.Suspense fallback={null}>
          <DesktopRemoteBridge
            project={currentProject}
            setlist={setlistQueue}
            activationCount={activationCountRef}
            updateProject={updateCurrentProject}
            triggerHost={remoteTriggerHost}
          />
        </React.Suspense>
      )}

      {DesktopAudioSettings && audioTriggerRef && (
        <React.Suspense fallback={null}>
          <DesktopAudioSettings triggerHost={audioTriggerHost} />
        </React.Suspense>
      )}

      {/* Output Level Window Dialog */}
      {isOutputLevelOpen && (
        <OutputLevelDialog
          onClose={() => setIsOutputLevelOpen(false)}
          settings={outputLevelSettings}
          setlistQueue={setlistQueue}
          onChange={updateOutputLevel}
          isRecalculating={isRecalculating}
          onRecalculate={recalculateSetlist}
          onBoostSongMix={handleBoostSongMix}
          onUndoBoostSongMix={handleUndoBoostSongMix}
          undoLiftBySongId={Object.fromEntries(
            Object.entries(mixLiftUndoMap).map(([id, u]) => [id, u.liftDb])
          )}
          playingSongId={transport.isPlaying ? currentProject?.id ?? null : null}
        />
      )}

      {/* Non-intrusive Action Feedback Toast */}
      {toastMessage && <ActionToast message={toastMessage} />}
      <DebugBadge />
    </div>
  );
}
