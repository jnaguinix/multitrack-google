// Caché PCM nativa de cada canción: avance de la decodificación (evento audio://import-progress), estado
// conocido «lista / no lista» para pintar la interfaz de forma síncrona y generación de la caché sin lanzar nunca
// dos decodificaciones a la vez del mismo proyecto. La usa `NativeAudioEngine`, que expone la misma API pública.

import type { SongProject } from '../types/project';
import { isPadOnlySong } from '../utils/padSong';
import { loadProjectStemsFromDb, extractStemArrayBuffer } from '../storage/projectDb';
import { pickNativeFolder, scanNativeFolder, checkFilesExist, importTrackBytesRaw } from '../utils/nativeDialog';
import { matchScannedFilesToTracks } from '../utils/nativeImportPlan';
import { debugMode } from '../utils/debugMode';

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface NativeImportProgress {
  percent: number;
  text: string;
  completed: boolean;
  /** Pista que se está decodificando (1-based). 0 si aún no se conoce. */
  trackNumber: number;
  totalTracks: number;
}

export interface CacheStatus {
  isReady: boolean;
  cachedCount: number;
  totalCount: number;
  /** Tamaño real en bytes de la caché PCM de la canción en disco (si se conoce). */
  sizeBytes?: number;
}

export interface CachedProjectInfo {
  isReady: boolean;
  cachedCount: number;
  totalCount: number;
  sizeBytes: number;
}

/**
 * ¿La generación de caché dejó TODAS las pistas del proyecto? Devuelve `null` si sí y, si no, el motivo en lenguaje
 * claro (errores del motor y pistas que faltan). Una caché parcial no es una caché «lista»: montarla daría una
 * canción con pistas ausentes o un error de carga después.
 */
export function importIncompleteReason(
  res: { tracks?: Array<{ trackId?: string }>; errors?: string[] } | null | undefined,
  expectedTrackIds: readonly string[]
): string | null {
  const imported = new Set((res?.tracks ?? []).map((t) => t.trackId).filter((id): id is string => Boolean(id)));
  const missing = expectedTrackIds.filter((id) => !imported.has(id));
  const errors = (res?.errors ?? []).filter(Boolean);
  if (missing.length === 0 && errors.length === 0) return null;
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`no se generó la caché de ${missing.length === 1 ? 'la pista' : 'las pistas'} ${missing.join(', ')}`);
  if (errors.length > 0) parts.push(errors.join('; '));
  return parts.join(' — ');
}

interface Deps {
  getInvoke: () => Invoke | null;
  /** Aviso visible para el usuario (toast). */
  notice: (msg: string) => void;
  /** Avisa cuando el usuario eligió una carpeta nueva para regenerar la caché, para guardar las nuevas rutas. */
  onTracksRelinked?: (
    projectId: string,
    folderPath: string,
    pathsByTrackId: Map<string, { filePath: string; fileName: string }>
  ) => void;
}

export class NativeCacheManager {
  private readonly listeners = new Set<() => void>();
  private readonly importProgressByProject = new Map<string, NativeImportProgress>();
  private readonly generatingCachePromises = new Map<string, Promise<boolean>>();
  /** Último estado conocido de la caché PCM nativa por proyecto (para pintar la interfaz de forma síncrona). */
  private readonly nativeReadyByProject = new Map<string, boolean>();
  /** Detalle real de la caché en disco (cantidad de pistas listas y bytes) devuelto por el backend. */
  private readonly nativeInfoByProject = new Map<string, CachedProjectInfo>();
  /** Último error real al generar caché por proyecto (visible en el aviso y en Diagnóstico). */
  private readonly lastErrorByProject = new Map<string, string>();
  /** Pistas de cada proyecto, para poder re-consultar el estado al terminar una importación. */
  private readonly trackIdsByProject = new Map<string, string[]>();
  /** Revisión por proyecto para descartar respuestas antiguas de `queryCacheStatus` que lleguen fuera de orden. */
  private readonly statusRevByProject = new Map<string, number>();

  constructor(private readonly deps: Deps) {}

  // ---------------------------------------------------------------------------------------------
  // Suscripción
  // ---------------------------------------------------------------------------------------------

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[NativeAudioEngine] Error en listener de caché:', err);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Avance de la decodificación
  // ---------------------------------------------------------------------------------------------

  /** Evento `audio://import-progress` del motor. */
  public handleProgressEvent(payload: any): void {
    if (!payload) return;
    const projId = payload.project_id || payload.projectId;
    let percent = Math.round(payload.percent || 0);
    const text = payload.track_name || '';
    const completed = Boolean(payload.completed);
    const totalTracks = Number(payload.total_tracks ?? payload.totalTracks ?? 0);
    // El backend envía cuántas pistas llevan terminadas; la que se está procesando es la siguiente.
    const rawIndex = Number(payload.track_index ?? payload.trackIndex ?? 0);
    let trackNumber = completed ? totalTracks : Math.min(rawIndex + 1, totalTracks || rawIndex + 1);

    // Los eventos salen de varios hilos y pueden llegar cruzados: mientras la importación sigue en
    // curso, ni el porcentaje ni el número de pista pueden retroceder.
    const prev = this.importProgressByProject.get(projId);
    if (prev && !prev.completed && !completed) {
      percent = Math.max(prev.percent, percent);
      trackNumber = Math.max(prev.trackNumber, trackNumber);
    }

    this.importProgressByProject.set(projId, {
      percent,
      text,
      completed,
      trackNumber,
      totalTracks,
    });

    this.notify();

    if (completed) {
      console.info(`[NativeAudioEngine] Importación de caché completada para proyecto '${projId}'`);
      this.recheckKnownProject(projId);
    }
  }

  public getImportProgress(projectId: string): NativeImportProgress | null {
    return this.importProgressByProject.get(projectId) || null;
  }

  public isProjectImporting(projectId: string): boolean {
    const prog = this.importProgressByProject.get(projectId);
    return Boolean(prog && !prog.completed);
  }

  public markImportStarted(projectId: string, text = 'Iniciando decodificación...', totalTracks = 0): void {
    this.importProgressByProject.set(projectId, {
      percent: 0,
      text,
      completed: false,
      trackNumber: 0,
      totalTracks,
    });
    this.notify();
  }

  public markImportCompleted(projectId: string): void {
    const prev = this.importProgressByProject.get(projectId);
    this.importProgressByProject.set(projectId, {
      percent: 100,
      text: 'Completado',
      completed: true,
      trackNumber: prev?.totalTracks ?? 0,
      totalTracks: prev?.totalTracks ?? 0,
    });
    this.notify();
    this.recheckKnownProject(projectId);
  }

  /** Texto "Pista N de M · P%" a partir del avance real emitido por el backend. */
  public formatImportProgress(projectId: string): string | null {
    const prog = this.importProgressByProject.get(projectId);
    if (!prog || prog.completed) return null;
    const pista = prog.totalTracks > 0 && prog.trackNumber > 0
      ? `Pista ${prog.trackNumber} de ${prog.totalTracks} · `
      : '';
    return `${pista}${prog.percent}%`;
  }

  // ---------------------------------------------------------------------------------------------
  // Estado de la caché
  // ---------------------------------------------------------------------------------------------

  /**
   * Estado conocido de la caché PCM nativa: `null` si aún no se consultó, `true`/`false` según el último
   * resultado del backend. Es síncrono para poder usarlo al renderizar tarjetas.
   */
  public isNativeCacheReady(projectId: string): boolean | null {
    const v = this.nativeReadyByProject.get(projectId);
    return v === undefined ? null : v;
  }

  /** Detalle real de la caché PCM en disco (`null` si aún no se consultó). */
  public getNativeCacheInfo(projectId: string): CachedProjectInfo | null {
    return this.nativeInfoByProject.get(projectId) ?? null;
  }

  /** Último motivo real por el que falló la generación de caché de esta canción, o `null` si no hubo error. */
  public getLastCacheError(projectId: string): string | null {
    return this.lastErrorByProject.get(projectId) ?? null;
  }

  /** Guarda el estado y avisa a los suscriptores solo si cambió (evita redibujados en bucle). */
  private setNativeReady(projectId: string, ready: boolean, info?: CachedProjectInfo): void {
    const prevReady = this.nativeReadyByProject.get(projectId);
    const prevInfo = this.nativeInfoByProject.get(projectId);
    this.nativeReadyByProject.set(projectId, ready);
    if (info) this.nativeInfoByProject.set(projectId, info);
    const infoChanged =
      Boolean(info) &&
      (!prevInfo ||
        prevInfo.isReady !== info!.isReady ||
        prevInfo.cachedCount !== info!.cachedCount ||
        prevInfo.totalCount !== info!.totalCount ||
        prevInfo.sizeBytes !== info!.sizeBytes);
    if (prevReady !== ready || infoChanged) this.notify();
  }

  /** Re-consulta el estado de un proyecto cuyas pistas ya conocemos (p. ej. al terminar una importación). */
  private recheckKnownProject(projectId: string): void {
    const trackIds = this.trackIdsByProject.get(projectId);
    if (!trackIds) return;
    this.queryCacheStatus(projectId, trackIds).catch((err) => {
      console.error(`[NativeAudioEngine] Error re-consultando la caché de '${projectId}':`, err);
    });
  }

  /** Consulta varias canciones a la vez (p. ej. el setlist al abrir la app o al cambiar). */
  public async refreshCacheStatuses(projects: SongProject[]): Promise<void> {
    await Promise.all(projects.map((p) => this.checkProjectCacheStatus(p)));
  }

  /** Consulta al backend y actualiza el estado síncrono. Lanza si el backend falla. */
  private async queryCacheStatus(projectId: string, trackIds: string[], rev?: number): Promise<CacheStatus> {
    const invoke = this.deps.getInvoke();
    if (!invoke) return { isReady: false, cachedCount: 0, totalCount: trackIds.length };

    const myRev = rev ?? (this.statusRevByProject.get(projectId) ?? 0) + 1;
    if (rev === undefined) this.statusRevByProject.set(projectId, myRev);

    const res: any = await invoke('audio_get_project_cache_status', {
      projectId,
      sampleRate: null,
      trackIds,
    });
    const isReady = Boolean(res?.isReady);
    const cachedCount = Number(res?.cachedTracksCount || 0);
    const totalCount = Number(res?.totalTracksCount || trackIds.length);
    const sizeBytes = Array.isArray(res?.tracks)
      ? res.tracks.reduce((sum: number, t: any) => {
          const frames = Number(t?.frameCount ?? t?.frame_count ?? 0);
          const ch = Number(t?.channels ?? 2);
          const bytesPerFrame = ch === 1 ? 2 : 4;
          return sum + (Number.isFinite(frames) && frames > 0 ? frames * bytesPerFrame : 0);
        }, 0)
      : 0;
    // Descartar si mientras llegaba esta respuesta se lanzó una consulta más reciente para este proyecto.
    if (this.statusRevByProject.get(projectId) === myRev) {
      this.setNativeReady(projectId, isReady, { isReady, cachedCount, totalCount, sizeBytes });
    }
    return {
      isReady,
      cachedCount,
      totalCount,
      sizeBytes,
    };
  }

  public async checkProjectCacheStatus(project: SongProject): Promise<CacheStatus> {
    if (isPadOnlySong(project)) {
      this.trackIdsByProject.set(project.id, []);
      this.setNativeReady(project.id, true);
      return { isReady: true, cachedCount: 0, totalCount: 0 };
    }
    const trackIds = project.tracks.map((t) => t.id);
    this.trackIdsByProject.set(project.id, trackIds);
    const myRev = (this.statusRevByProject.get(project.id) ?? 0) + 1;
    this.statusRevByProject.set(project.id, myRev);
    try {
      return await this.queryCacheStatus(project.id, trackIds, myRev);
    } catch (err) {
      console.error(`[NativeAudioEngine] Error consultando el estado de la caché de '${project.id}':`, err);
      // No pisar el mapa con un fallo antiguo si ya salió una consulta más reciente.
      if (this.statusRevByProject.get(project.id) === myRev) {
        this.setNativeReady(project.id, false);
      }
      return { isReady: false, cachedCount: 0, totalCount: trackIds.length };
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Generar la caché
  // ---------------------------------------------------------------------------------------------

  /**
   * Genera la caché PCM nativa de un proyecto. Nunca lanza dos decodificaciones a la vez
   * para el mismo proyecto: si ya hay una en curso (propia o iniciada por otro camino,
   * `isProjectImporting`), espera a esa y devuelve si la caché quedó lista.
   *
   * Si los archivos originales ya no están, NO abre el selector de carpetas por su cuenta: esta función la llama
   * también `loadProject` al montar una canción (p. ej. al abrir la app), y una ventana del sistema sin que nadie
   * la pida es un problema en directo. Solo con `askForFolder` (botones «Generar caché nativa» y «Optimizar»,
   * que son una orden del usuario) se le pide la carpeta; sin ella falla con un mensaje que dice qué hacer.
   */
  public async generateNativeCacheForProject(
    project: SongProject,
    onProgress?: (percent: number, text: string) => void,
    options: { askForFolder?: boolean } = {}
  ): Promise<boolean> {
    if (isPadOnlySong(project)) {
      this.setNativeReady(project.id, true);
      return true;
    }
    const inFlight = this.generatingCachePromises.get(project.id);
    if (inFlight) {
      const unsubscribe = this.forwardRealProgress(project.id, onProgress);
      try {
        return await inFlight;
      } finally {
        unsubscribe();
      }
    }

    if (this.isProjectImporting(project.id)) {
      const unsubscribe = this.forwardRealProgress(project.id, onProgress);
      try {
        await this.waitForImportToFinish(project.id);
        return (await this.checkProjectCacheStatus(project)).isReady;
      } finally {
        unsubscribe();
      }
    }

    this.trackIdsByProject.set(project.id, project.tracks.map((t) => t.id));
    this.markImportStarted(project.id, 'Preparando decodificación...', project.tracks.length);
    const unsubscribe = this.forwardRealProgress(project.id, onProgress);
    const task = this.runGenerateNativeCache(project, onProgress, options.askForFolder === true).finally(() => {
      // Si el backend no llegó a emitir `completed` (error/cancelación), no dejar el proyecto
      // marcado como "importando" para siempre.
      if (this.isProjectImporting(project.id)) this.markImportCompleted(project.id);
      this.generatingCachePromises.delete(project.id);
      unsubscribe();
    });
    this.generatingCachePromises.set(project.id, task);
    return task;
  }

  /** Reenvía a `onProgress` el avance real (audio://import-progress) mientras dure la decodificación. */
  private forwardRealProgress(
    projectId: string,
    onProgress?: (percent: number, text: string) => void
  ): () => void {
    if (!onProgress) return () => {};
    return this.subscribe(() => {
      const prog = this.importProgressByProject.get(projectId);
      if (!prog || prog.completed || prog.trackNumber === 0) return;
      const label = this.formatImportProgress(projectId) ?? `${prog.percent}%`;
      onProgress(prog.percent, `${label}${prog.text ? ` · ${prog.text}` : ''}`);
    });
  }

  private waitForImportToFinish(projectId: string): Promise<void> {
    return new Promise((resolve) => {
      if (!this.isProjectImporting(projectId)) return resolve();
      const unsubscribe = this.subscribe(() => {
        if (!this.isProjectImporting(projectId)) {
          unsubscribe();
          resolve();
        }
      });
    });
  }

  private async runGenerateNativeCache(
    project: SongProject,
    onProgress?: (percent: number, text: string) => void,
    askForFolder = false
  ): Promise<boolean> {
    const invoke = this.deps.getInvoke();
    if (!invoke) return false;

    try {
      this.lastErrorByProject.delete(project.id);
      debugMode.trace('carga', () => `generar caché nativa: «${project.title}» (${project.tracks.length} pistas)`);
      onProgress?.(5, 'Comprobando rutas de origen...');

      // 1. INTENTO 1: Rutas de archivos originales en disco (track.filePath)
      const tracksWithPaths = project.tracks.filter((t) => Boolean(t.filePath));
      const missingFileNames: string[] = [];
      for (const t of project.tracks) {
        if (!t.filePath) missingFileNames.push(t.fileName || t.name);
      }
      if (tracksWithPaths.length === project.tracks.length && tracksWithPaths.length > 0) {
        const paths = tracksWithPaths.map((t) => t.filePath!);
        const existResults = await checkFilesExist(paths);
        tracksWithPaths.forEach((t, i) => {
          if (!existResults[i]) missingFileNames.push(t.fileName || t.name);
        });
        const allExist = existResults.every(Boolean);

        if (allExist) {
          onProgress?.(15, `Decodificando ${paths.length} pistas desde rutas originales...`);
          const filesToImport = tracksWithPaths.map((t) => ({
            filePath: t.filePath!,
            trackId: t.id,
          }));

          const res: any = await invoke('audio_import_tracks', {
            projectId: project.id,
            files: filesToImport,
            targetSampleRate: null,
          });

          const problem = importIncompleteReason(res, project.tracks.map((t) => t.id));
          if (!problem && res?.tracks && res.tracks.length > 0) {
            this.lastErrorByProject.delete(project.id);
            debugMode.trace('carga', () => `caché nativa lista para «${project.title}» (${res.tracks.length} pistas)`);
            onProgress?.(100, `¡Caché nativa generada para ${res.tracks.length} pistas!`);
            this.notify();
            await this.checkProjectCacheStatus(project);
            return true;
          }
          if (problem) {
            // Caché parcial o totalmente fallida: refrescar estado y mostrar el motivo real (nunca ocultar `res.errors`).
            this.notify();
            await this.checkProjectCacheStatus(project);
            throw new Error(`Caché incompleta: ${problem}`);
          }
        }
      }

      // 2. INTENTO 2: Audios guardados en almacenamiento IndexedDB (versión web o drag & drop)
      onProgress?.(20, 'Buscando pistas en almacenamiento local (IndexedDB)...');
      const stems = await loadProjectStemsFromDb(project.id);
      if (stems && stems.length > 0) {
        const total = stems.length;
        let completed = 0;
        const importedIds = new Set<string>();
        const stemErrors: string[] = [];

        for (let i = 0; i < total; i++) {
          const stem = stems[i];
          const label = stem.fileName || stem.trackId;
          onProgress?.(
            Math.round(20 + ((i + 1) / total) * 75),
            `Decodificando "${label}" (${i + 1}/${total})...`
          );

          try {
            const arrayBuf = await extractStemArrayBuffer(stem);
            if (!arrayBuf || arrayBuf.byteLength === 0) {
              stemErrors.push(`${label}: sin datos`);
              continue;
            }

            await importTrackBytesRaw(
              project.id,
              stem.trackId,
              stem.fileName || `${stem.trackId}.mp3`,
              new Uint8Array(arrayBuf)
            );
            completed++;
            importedIds.add(stem.trackId);
          } catch (stemErr: any) {
            console.warn(`[NativeAudioEngine] Falló la pista IndexedDB "${label}":`, stemErr);
            stemErrors.push(`${label}: ${stemErr?.message || stemErr}`);
          }
        }

        if (completed > 0 || stemErrors.length > 0) {
          this.notify();
          await this.checkProjectCacheStatus(project);
          const problem = importIncompleteReason(
            {
              tracks: [...importedIds].map((trackId) => ({ trackId })),
              errors: stemErrors,
            },
            project.tracks.map((t) => t.id)
          );
          if (problem) throw new Error(`Caché incompleta: ${problem}`);
          onProgress?.(100, `¡Caché nativa generada para ${completed} pistas!`);
          return true;
        }
      }

      // 3. INTENTO 3: Solicitar carpeta con selector nativo de Windows (solo si el usuario lo pidió)
      if (!askForFolder) {
        const missingDetail =
          missingFileNames.length > 0
            ? ` (faltan: ${missingFileNames.slice(0, 4).join(', ')}${missingFileNames.length > 4 ? ` y ${missingFileNames.length - 4} más` : ''})`
            : '';
        throw new Error(
          `No se encuentran los archivos originales de "${project.title}"${missingDetail}. Usa «Generar caché nativa» o «Reubicar carpeta» para elegir su carpeta.`
        );
      }
      onProgress?.(30, `Solicitando carpeta original para "${project.title}"...`);
      const selectedFolder = await pickNativeFolder();
      if (!selectedFolder) {
        throw new Error('Operación cancelada: no se seleccionó ninguna carpeta.');
      }

      onProgress?.(45, `Escaneando carpeta "${selectedFolder}"...`);
      const scanned = await scanNativeFolder(selectedFolder);
      if (!scanned.files || scanned.files.length === 0) {
        throw new Error('No se encontraron archivos de audio compatibles en la carpeta seleccionada.');
      }

      // Cada archivo va a SU pista (por nombre de archivo y luego de pista, una sola vez cada una). Un archivo sin
      // pareja no se importa: la comprobación de pistas completas de abajo avisa de las que falten.
      const matches = matchScannedFilesToTracks(scanned.files, project.tracks);
      if (matches.length === 0) {
        throw new Error('Ningún archivo de la carpeta coincide con las pistas de la canción. Elige la carpeta correcta o reimporta la canción.');
      }
      const pathsByTrackId = new Map<string, { filePath: string; fileName: string }>();
      const filesToImport = matches.map(({ file, track }) => {
        pathsByTrackId.set(track.id, { filePath: file.filePath, fileName: file.fileName });
        return { filePath: file.filePath, trackId: track.id };
      });
      this.deps.onTracksRelinked?.(project.id, selectedFolder, pathsByTrackId);

      onProgress?.(60, `Decodificando ${filesToImport.length} pistas...`);
      const res: any = await invoke('audio_import_tracks', {
        projectId: project.id,
        files: filesToImport,
        targetSampleRate: null,
      });

      const problem = importIncompleteReason(res, project.tracks.map((t) => t.id));
      if (!problem && res?.tracks && res.tracks.length > 0) {
        this.lastErrorByProject.delete(project.id);
        this.notify();
        await this.checkProjectCacheStatus(project);
        onProgress?.(100, `¡Caché nativa generada para ${res.tracks.length} pistas!`);
        return true;
      }
      if (problem) {
        this.notify();
        await this.checkProjectCacheStatus(project);
        throw new Error(`Caché incompleta: ${problem}`);
      }

      throw new Error('No se generaron pistas en la caché.');
    } catch (err: any) {
      const msg = err?.message || String(err);
      this.lastErrorByProject.set(project.id, msg);
      debugMode.error(`caché (${project.title})`, msg);
      console.error('[NativeAudioEngine] Error generando caché nativa:', err);
      this.notify();
      onProgress?.(0, `Error: ${msg}`);
      this.deps.notice(`Error al generar caché nativa: ${msg}`);
      return false;
    }
  }
}
