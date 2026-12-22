import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SongProject } from '../types/project';
import { nativeAudioEngine } from '../audio/nativeAudioEngine';
import { projectSaves } from '../storage/projectSaves';
import { logAsyncError } from '../utils/asyncErrors';
import { isPadOnlySong } from '../utils/padSong';
import {
  CURRENT_LOUDNESS_VERSION,
  DEFAULT_OUTPUT_LEVEL_SETTINGS,
  sanitizeOutputLevelSettings,
  type OutputLevelSettings,
} from '../utils/outputLevelPolicy';

const STORAGE_KEY = 'omnitracks.outputLevel.v1';

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const getInvoke = (): Invoke | null => {
  if (typeof window === 'undefined') return null;
  return (window as any).__TAURI__?.core?.invoke ?? null;
};

function loadFallbackSettings(): OutputLevelSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_OUTPUT_LEVEL_SETTINGS;
    return sanitizeOutputLevelSettings(JSON.parse(raw));
  } catch {
    // catch-ok: almacenamiento local inaccesible o JSON corrupto; se usa el valor por defecto
    return DEFAULT_OUTPUT_LEVEL_SETTINGS;
  }
}

/** Huella compacta de los controles de mezcla que afectan el volumen final de la sala. */
function projectMixKey(project: SongProject | null): string {
  if (!project || isPadOnlySong(project)) return '';
  return project.tracks
    .map((t) => {
      const g = Number.isFinite(t.gain) ? t.gain.toFixed(3) : '1.000';
      const p = Number.isFinite(t.pan) ? t.pan.toFixed(2) : '0.00';
      return `${t.id}:${g}:${p}:${t.muted ? 1 : 0}:${t.monitorOnly ? 1 : 0}:${t.splitSequence ? 1 : 0}:${t.bus}`;
    })
    .join('|');
}

/**
 * Carga y persiste la «Ventana de salida» (piso y techo para música), mantiene
 * sincronizado `nativeAudioEngine`, y dispara el recálculo de sonoridad en segundo
 * plano cuando cambian los faders, paneos o mutes de la mezcla (siempre en pausa).
 */
export function useOutputLevel(currentProject: SongProject | null, isPlaying = false) {
  const [settings, setSettings] = useState<OutputLevelSettings>(() =>
    typeof window === 'undefined' ? DEFAULT_OUTPUT_LEVEL_SETTINGS : loadFallbackSettings()
  );
  const [loaded, setLoaded] = useState(false);
  const [isRecalculating, setIsRecalculating] = useState(false);
  const lastMixByProjectRef = useRef<Map<string, string>>(new Map());
  const upgradedProjectsRef = useRef<Set<string>>(new Set());
  const recalcTimerRef = useRef<number | null>(null);

  // Carga inicial desde el motor nativo (fuente de verdad en escritorio).
  useEffect(() => {
    const invoke = getInvoke();
    if (!invoke) {
      setLoaded(true);
      return;
    }
    let cancelled = false;
    invoke<OutputLevelSettings>('audio_get_output_level')
      .then((remote) => {
        if (cancelled) return;
        const clean = sanitizeOutputLevelSettings(remote);
        setSettings(clean);
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
        } catch {
          // catch-ok: respaldo local opcional; el motor ya guarda output_level.json
        }
        setLoaded(true);
      })
      .catch((err) => {
        logAsyncError('leer la ventana de salida')(err);
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Reenvía ajustes explícitos al adaptador (nunca pisa `currentProject` ni su fader manual).
  useEffect(() => {
    nativeAudioEngine.setOutputLevelSettings(settings);
  }, [settings]);

  // Si llega una nueva medición en segundo plano para la canción actual, la aplica sin pisar faders
  // y la pospone si la canción ya está reproduciendo.
  const currentId = currentProject?.id ?? null;
  const currentLoudness = currentProject?.loudness;
  const currentSignature = currentLoudness?.signature ?? '';
  const currentAnalyzedAt = currentLoudness?.analyzedAt ?? 0;
  useEffect(() => {
    if (!currentId || !currentLoudness) return;
    nativeAudioEngine.notifyLoudnessUpdated(currentId, currentLoudness);
    setIsRecalculating(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, currentSignature, currentAnalyzedAt]);

  // Recalcula la canción actual o todo el Setlist tras volcar los guardados pendientes a disco.
  const recalculate = useCallback(async (projectId?: string) => {
    const invoke = getInvoke();
    if (!invoke) return;
    setIsRecalculating(true);
    try {
      if (projectId) await projectSaves.flush(projectId);
      else await projectSaves.flushAll();
      const queued = await invoke<number>('audio_analyze_loudness', projectId ? { projectId } : {});
      if (!queued) setIsRecalculating(false);
      else {
        // Respaldo de seguridad por si no llega evento (p. ej. canción ya al día).
        if (recalcTimerRef.current !== null) window.clearTimeout(recalcTimerRef.current);
        recalcTimerRef.current = window.setTimeout(() => setIsRecalculating(false), 6000);
      }
    } catch (err) {
      setIsRecalculating(false);
      logAsyncError('recalcular el volumen de la mezcla')(err);
    }
  }, []);

  // Detecta cambios de faders/paneo/mute/Int. en la canción actual y re-analiza en pausa (~300 ms después).
  // `lastMixByProjectRef` se actualiza SOLO cuando el recálculo se dispara de verdad: si el usuario pulsa Play
  // antes de 300 ms el cambio NO se pierde y se recalculará en la próxima pausa/stop.
  const mixKey = useMemo(() => projectMixKey(currentProject), [currentProject]);
  useEffect(() => {
    if (!currentId || !mixKey) return;
    const prev = lastMixByProjectRef.current.get(currentId);
    if (prev === undefined) {
      lastMixByProjectRef.current.set(currentId, mixKey);
      return;
    }
    if (prev === mixKey) return;
    if (isPlaying) return;
    const timer = window.setTimeout(() => {
      lastMixByProjectRef.current.set(currentId, mixKey);
      void recalculate(currentId);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [currentId, mixKey, isPlaying, recalculate]);

  // Si la canción montada (incluso una fuera del Setlist) aún tiene medida anterior a v5 (sin `baseGain`),
  // pide una actualización automática en pausa para habilitar compensación instantánea sin desfase.
  const currentRefVersion = currentLoudness?.referenceVersion ?? 0;
  const isPadOnlyCurrent = currentProject ? isPadOnlySong(currentProject) : true;
  useEffect(() => {
    if (!currentId || isPadOnlyCurrent || isPlaying) return;
    if (currentRefVersion >= CURRENT_LOUDNESS_VERSION) {
      upgradedProjectsRef.current.add(currentId);
      return;
    }
    if (upgradedProjectsRef.current.has(currentId)) return;
    const timer = window.setTimeout(() => {
      upgradedProjectsRef.current.add(currentId);
      void recalculate(currentId);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [currentId, isPadOnlyCurrent, isPlaying, currentRefVersion, recalculate]);

  useEffect(
    () => () => {
      if (recalcTimerRef.current !== null) window.clearTimeout(recalcTimerRef.current);
    },
    []
  );

  const updateOutputLevel = useCallback(async (next: OutputLevelSettings) => {
    const clean = sanitizeOutputLevelSettings(next);
    setSettings(clean);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // catch-ok: respaldo local opcional
    }
    const invoke = getInvoke();
    if (!invoke) return;
    try {
      const saved = await invoke<OutputLevelSettings>('audio_set_output_level', { settings: clean });
      setSettings(sanitizeOutputLevelSettings(saved));
    } catch (err) {
      logAsyncError('guardar la ventana de salida')(err);
    }
  }, []);

  return {
    outputLevelSettings: settings,
    outputLevelLoaded: loaded,
    isRecalculating,
    recalculateSetlist: () => recalculate(),
    recalculateSong: (projectId: string) => void recalculate(projectId),
    updateOutputLevel,
  };
}
