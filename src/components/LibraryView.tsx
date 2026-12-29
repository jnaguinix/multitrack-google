import React, { useEffect, useMemo, useState } from 'react';
import {
  Search,
  Download,
  MoreHorizontal,
  Trash2,
  CheckCircle2,
  FolderPlus,
  ListPlus,
  ListMinus,
  Zap,
  HardDrive,
  Edit3,
  Check,
  Plus,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import { SongProject } from '../types/project';
import { audioEngine } from '../audio/audioEngine';
import { nativeAudioEngine } from '../audio/nativeAudioEngine';
import { isFsAccessSupported } from '../storage/sourceFiles';
import { isDesktopApp } from '../utils/nativeDialog';
import { formatMmSs } from './TransportDeck';
import { SongMetadataEditModal } from './modals/SongMetadataEditModal';
import { filterSongs } from '../utils/songSearch';
import { filterLibrarySongs } from '../utils/padSong';
import { useProgressiveList } from '../hooks/useProgressiveList';
import { MenuItem, MenuSeparator, PopoverMenu } from './ui/Menu';

interface LibraryViewProps {
  projects: SongProject[];
  currentProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  onAddToSetlist: (projectId: string) => void;
  onRemoveFromSetlist?: (projectId: string) => void;
  onDeleteProject: (projectId: string) => void;
  onExportJson: (project: SongProject) => void;
  onOptimizeProject: (project: SongProject) => void;
  onRelinkProject?: (project: SongProject) => void;
  onUpdateSongMetadata?: (updated: SongProject) => void;
}

const titleCollator = new Intl.Collator('es', { sensitivity: 'base' });

type LibraryFilter = 'all' | 'setlist' | 'uncached';

function safeMenuId(id: string): string {
  return `library-song-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

function resolveSongCacheState(proj: SongProject, desktop: boolean) {
  const importing = desktop ? nativeAudioEngine.getImportProgress(proj.id) : null;
  const isImporting = Boolean(importing && !importing.completed);
  const info = desktop ? nativeAudioEngine.getNativeCacheInfo(proj.id) : null;
  const readyFromEngine = desktop ? nativeAudioEngine.isNativeCacheReady(proj.id) : null;
  const isReady = readyFromEngine !== null ? readyFromEngine : audioEngine.isProjectPcmReady(proj);
  const cachedCount = info?.cachedCount ?? (isReady ? proj.tracks.length : 0);
  const totalCount = info?.totalCount ?? proj.tracks.length;
  const isPartial = !isReady && cachedCount > 0 && cachedCount < totalCount;
  const sizeMB = audioEngine.getProjectPcmEstimatedMB(proj);
  const lastError = desktop ? nativeAudioEngine.getLastCacheError(proj.id) : null;
  return { isImporting, importPercent: importing?.percent ?? 0, isReady, isPartial, cachedCount, totalCount, sizeMB, lastError };
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  projects,
  currentProjectId,
  onSelectProject,
  onAddToSetlist,
  onRemoveFromSetlist,
  onDeleteProject,
  onExportJson,
  onOptimizeProject,
  onRelinkProject,
  onUpdateSongMetadata,
}) => {
  const desktop = isDesktopApp();
  const [editingMetadataSong, setEditingMetadataSong] = useState<SongProject | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'name' | 'recent' | 'bpm'>('name');
  const [filter, setFilter] = useState<LibraryFilter>('all');
  const [cacheVersion, setCacheVersion] = useState(0);

  const libraryProjects = useMemo(() => filterLibrarySongs(projects), [projects]);

  // En escritorio, suscribirse al estado real de la caché nativa y consultar todas las canciones de la biblioteca
  // (antes solo se consultaba el Setlist y las demás aparecían como «Sin optimizar» aunque ya tuvieran caché).
  useEffect(() => {
    if (!desktop) return;
    return nativeAudioEngine.subscribeCache(() => setCacheVersion((v) => v + 1));
  }, [desktop]);

  const cacheRefreshKey = useMemo(
    () => libraryProjects.map((p) => `${p.id}:${p.tracks.length}`).join('|'),
    [libraryProjects]
  );
  useEffect(() => {
    if (!desktop || libraryProjects.length === 0) return;
    void nativeAudioEngine.refreshCacheStatuses(libraryProjects);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop, cacheRefreshKey]);

  const cacheById = useMemo(() => {
    void cacheVersion;
    const map = new Map<string, ReturnType<typeof resolveSongCacheState>>();
    for (const p of libraryProjects) {
      map.set(p.id, resolveSongCacheState(p, desktop));
    }
    return map;
  }, [libraryProjects, desktop, cacheVersion]);

  const counts = useMemo(() => {
    let setlist = 0;
    let uncached = 0;
    for (const p of libraryProjects) {
      if (p.inSetlist) setlist++;
      if (!cacheById.get(p.id)?.isReady) uncached++;
    }
    return { all: libraryProjects.length, setlist, uncached };
  }, [libraryProjects, cacheById]);

  const sortedProjects = useMemo(() => {
    let filtered = filterSongs(libraryProjects, query);
    if (filter === 'setlist') filtered = filtered.filter((p) => Boolean(p.inSetlist));
    filtered.sort((a, b) => {
      if (sort === 'recent') return (b.updatedAt || 0) - (a.updatedAt || 0);
      if (sort === 'bpm') {
        const ba = a.bpm > 0 ? a.bpm : Number.POSITIVE_INFINITY;
        const bb = b.bpm > 0 ? b.bpm : Number.POSITIVE_INFINITY;
        if (ba !== bb) return ba - bb;
      }
      return titleCollator.compare(a.title, b.title);
    });
    return filtered;
  }, [libraryProjects, query, sort, filter]);

  // El avance de la caché solo cambia qué canciones se ven en el filtro «Sin caché».
  const visibleProjects = useMemo(
    () => filter === 'uncached' ? sortedProjects.filter((p) => !cacheById.get(p.id)?.isReady) : sortedProjects,
    [sortedProjects, filter, cacheById]
  );

  const { shown, hasMore, remaining, showMore, sentinelRef } = useProgressiveList(
    visibleProjects,
    `${query}|${sort}|${filter}`
  );

  return (
    <div className="flex-1 min-w-0 bg-studio-ground p-4 sm:p-6 overflow-y-auto">
      <div className="max-w-7xl mx-auto space-y-5">
        {/* Cabecera */}
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--lt-line)] pb-4">
          <div>
            <h1 className="text-2xl font-bold text-[var(--lt-text)]">Biblioteca</h1>
            <p className="text-sm text-[var(--lt-mut)] mt-1">
              {desktop
                ? 'Canciones guardadas en este equipo. Las pistas originales nunca se modifican.'
                : 'Canciones guardadas en este navegador.'}
            </p>
          </div>
          <div className="text-xs text-[var(--lt-mut)] tabular-nums">
            {counts.setlist} en el Setlist · {counts.all - counts.uncached} con caché lista
          </div>
        </div>

        {/* Barra de búsqueda, filtros y orden */}
        <div className="space-y-3">
          <div className="lt-library-toolbar">
            <h2 className="text-base font-semibold text-[var(--lt-text)]">
              Canciones (
              {query.trim() || filter !== 'all'
                ? `${visibleProjects.length} de ${libraryProjects.length}`
                : libraryProjects.length}
              )
            </h2>
            <label className="lt-picker-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar por nombre, artista, tono o BPM"
                aria-label="Buscar canción"
              />
            </label>
            <div className="lt-picker-sort" role="group" aria-label="Ordenar por">
              {(
                [
                  ['name', 'Nombre'],
                  ['recent', 'Recientes'],
                  ['bpm', 'BPM'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="lt-control"
                  aria-pressed={sort === key}
                  onClick={() => setSort(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrar canciones">
            {(
              [
                ['all', `Todas (${counts.all})`],
                ['setlist', `En setlist (${counts.setlist})`],
                ['uncached', `Sin caché (${counts.uncached})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="lt-control lt-library-chip"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Vacío */}
          {libraryProjects.length === 0 && (
            <p className="rounded-lg border border-[var(--lt-line)] bg-[var(--lt-panel)] p-5 text-sm text-[var(--lt-mut)]">
              Pulsa «Importar» arriba para añadir tu primera canción.
            </p>
          )}
          {libraryProjects.length > 0 && visibleProjects.length === 0 && (
            <p className="rounded-lg border border-[var(--lt-line)] bg-[var(--lt-panel)] p-5 text-sm text-[var(--lt-mut)]">
              Ninguna canción coincide con el filtro actual{query.trim() ? ` («${query}»)` : ''}.
            </p>
          )}

          {/* Cuadrícula compacta en 2 columnas */}
          {shown.length > 0 && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3" role="list">
              {shown.map((proj) => {
                const isCurrent = proj.id === currentProjectId;
                const durSec =
                  proj.durationSec ||
                  ((proj.totalBars || 24) * (proj.beatsPerBar || 4) * 60) / (proj.bpm || 120);
                const cache = cacheById.get(proj.id)!;
                const menuId = safeMenuId(proj.id);

                return (
                  <article
                    key={proj.id}
                    role="listitem"
                    className="lt-library-card"
                    data-current={isCurrent || undefined}
                    data-in-setlist={proj.inSetlist || undefined}
                  >
                    {/* Fila superior: título, editar y acciones */}
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <h3
                            onDoubleClick={() => setEditingMetadataSong(proj)}
                            title={`${proj.title} · Doble clic para editar metadatos`}
                            className="text-sm sm:text-base font-bold text-[var(--lt-text)] truncate cursor-pointer hover:text-[var(--lt-accent)] transition-colors"
                          >
                            {proj.title}
                          </h3>
                          <button
                            type="button"
                            onClick={() => setEditingMetadataSong(proj)}
                            title="Editar título, artista, tono, BPM y compás"
                            aria-label={`Editar metadatos de ${proj.title}`}
                            className="p-1 rounded text-[var(--lt-mut)] hover:text-[var(--lt-text)] hover:bg-[var(--lt-strip)] transition-colors cursor-pointer shrink-0"
                          >
                            <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                        <p className="text-xs text-[var(--lt-mut)] truncate mt-0.5">{proj.artist}</p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {proj.inSetlist && onRemoveFromSetlist ? (
                          <button
                            type="button"
                            className="lt-control lt-library-btn"
                            data-active="true"
                            onClick={() => onRemoveFromSetlist(proj.id)}
                            title="Quitar del Setlist (permanece en la Biblioteca)"
                            aria-label={`Quitar ${proj.title} del Setlist`}
                          >
                            <Check size={13} aria-hidden="true" />
                            <span>Setlist</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="lt-control lt-library-btn"
                            onClick={() => onAddToSetlist(proj.id)}
                            title="Añadir esta canción al Setlist"
                            aria-label={`Añadir ${proj.title} al Setlist`}
                          >
                            <Plus size={13} aria-hidden="true" />
                            <span>Setlist</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className={`lt-control lt-library-btn ${isCurrent ? 'lt-btn-primary' : ''}`}
                          onClick={() => onSelectProject(proj.id)}
                        >
                          {isCurrent ? 'Abierta' : 'Abrir'}
                        </button>
                        <button
                          type="button"
                          popoverTarget={menuId}
                          aria-label={`Acciones de ${proj.title}`}
                          className="lt-control lt-icon-control lt-library-more"
                        >
                          <MoreHorizontal size={16} aria-hidden="true" />
                        </button>
                        <PopoverMenu id={menuId} label={`Acciones de ${proj.title}`}>
                          {proj.inSetlist && onRemoveFromSetlist ? (
                            <MenuItem
                              icon={ListMinus}
                              label="Quitar del Setlist"
                              title="Quitar esta canción del Setlist (permanece en la biblioteca)"
                              onSelect={() => onRemoveFromSetlist(proj.id)}
                            />
                          ) : (
                            <MenuItem
                              icon={ListPlus}
                              label="Añadir al Setlist"
                              onSelect={() => onAddToSetlist(proj.id)}
                            />
                          )}
                          <MenuItem
                            icon={Edit3}
                            label="Editar metadatos"
                            title="Editar título, artista, BPM, compás y tono"
                            onSelect={() => setEditingMetadataSong(proj)}
                          />
                          {onRelinkProject && (desktop || (!cache.isReady && isFsAccessSupported())) && (
                            <MenuItem
                              icon={FolderPlus}
                              label="Ubicar carpeta"
                              title="Elegir la carpeta donde están ahora los stems originales de esta canción"
                              onSelect={() => onRelinkProject(proj)}
                            />
                          )}
                          {!cache.isReady && proj.tracks.length > 0 && (
                            <MenuItem
                              icon={Zap}
                              label="Generar caché"
                              title="Generar la caché PCM nativa de esta canción"
                              onSelect={() => onOptimizeProject(proj)}
                            />
                          )}
                          <MenuItem
                            icon={Download}
                            label="Exportar JSON"
                            title="Exportar configuración del proyecto en JSON"
                            onSelect={() => onExportJson(proj)}
                          />
                          <MenuSeparator />
                          <MenuItem
                            icon={Trash2}
                            label="Eliminar canción"
                            title="Eliminar la canción de la biblioteca (los archivos originales no se tocan)"
                            danger
                            onSelect={() => onDeleteProject(proj.id)}
                          />
                        </PopoverMenu>
                      </div>
                    </div>

                    {/* Fila inferior: metadatos + estados reales */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--lt-line)]/70">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--lt-mut)] tabular-nums">
                        <span>{formatMmSs(durSec)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{proj.bpm} BPM</span>
                        <span aria-hidden="true">·</span>
                        <span>{proj.keySignature}</span>
                        <span aria-hidden="true">·</span>
                        <span>{proj.tracks.length} pistas</span>
                        <span aria-hidden="true">·</span>
                        <span>{proj.sections.length} marc.</span>
                      </div>

                      <div className="flex items-center gap-1.5 text-xs shrink-0">
                        {isCurrent && (
                          <span className="inline-flex items-center gap-1 text-[var(--lt-accent)] font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Activa</span>
                          </span>
                        )}
                        {cache.isImporting ? (
                          <span className="lt-library-badge" data-tone="busy">
                            <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                            <span>Caché {cache.importPercent}%</span>
                          </span>
                        ) : cache.isReady ? (
                          <span
                            title={
                              cache.sizeMB > 0
                                ? `Caché lista en disco (${cache.sizeMB} MB). Carga instantánea.`
                                : 'Caché lista en disco.'
                            }
                            className="lt-library-badge"
                            data-tone="ready"
                          >
                            <HardDrive className="w-3 h-3" aria-hidden="true" />
                            <span>{cache.sizeMB > 0 ? `PCM · ${cache.sizeMB} MB` : 'PCM listo'}</span>
                          </span>
                        ) : cache.lastError ? (
                          <span title={cache.lastError} className="lt-library-badge" data-tone="error">
                            <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                            <span>Error caché</span>
                          </span>
                        ) : cache.isPartial ? (
                          <span
                            title={`${cache.cachedCount} de ${cache.totalCount} pistas cacheadas`}
                            className="lt-library-badge"
                            data-tone="warn"
                          >
                            <span>
                              Parcial {cache.cachedCount}/{cache.totalCount}
                            </span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onOptimizeProject(proj)}
                            className="lt-library-badge lt-library-badge-btn"
                            title="Pulsa para generar la caché nativa de esta canción"
                          >
                            <Zap className="w-3 h-3" aria-hidden="true" />
                            <span>Generar caché</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {hasMore && (
            <div ref={sentinelRef} className="lt-list-more">
              <button type="button" className="lt-control" onClick={showMore}>
                Mostrar {Math.min(remaining, 40)} más ({remaining} sin mostrar)
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Metadata Edit Modal */}
      {editingMetadataSong && (
        <SongMetadataEditModal
          isOpen={Boolean(editingMetadataSong)}
          song={editingMetadataSong}
          onClose={() => setEditingMetadataSong(null)}
          onSave={(updated) => {
            onUpdateSongMetadata?.(updated);
            setEditingMetadataSong(null);
          }}
        />
      )}
    </div>
  );
};
