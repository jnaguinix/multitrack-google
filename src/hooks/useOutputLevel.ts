import { useCallback, useEffect, useState } from 'react';
import type { SongProject } from '../types/project';
import { nativeAudioEngine } from '../audio/nativeAudioEngine';
import { logAsyncError } from '../utils/asyncErrors';
import {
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

/**
 * Carga y persiste la «Ventana de salida» (piso y techo para música) y la mantiene
 * sincronizada con `nativeAudioEngine` para que el ajuste fijo por canción y el techo
 * suave en tiempo real se apliquen de inmediato.
 */
export function useOutputLevel(currentProject: SongProject | null) {
  const [settings, setSettings] = useState<OutputLevelSettings>(() =>
    typeof window === 'undefined' ? DEFAULT_OUTPUT_LEVEL_SETTINGS : loadFallbackSettings()
  );
  const [loaded, setLoaded] = useState(false);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, currentSignature, currentAnalyzedAt]);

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
    updateOutputLevel,
  };
}
