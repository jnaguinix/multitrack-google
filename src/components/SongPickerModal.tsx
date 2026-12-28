import React, { useMemo, useRef, useState } from 'react';
import { Check, Disc3, FolderPlus, Music, Plus, Search, Upload } from 'lucide-react';
import { SongProject } from '../types/project';
import { pickAudioSources } from '../storage/sourceFiles';
import { isDesktopApp, pickNativeFiles, pickNativeFolder } from '../utils/nativeDialog';
import { formatMmSs } from './TransportDeck';
import { filterSongs } from '../utils/songSearch';
import { filterLibrarySongs } from '../utils/padSong';
import { useProgressiveList } from '../hooks/useProgressiveList';
import { Dialog, DialogHeader } from './ui/Dialog';

interface SongPickerModalProps {
  songs: SongProject[];
  setlistIds: Set<string>;
  onClose: () => void;
  onAddToSetlist: (songId: string) => void;
  onRemoveFromSetlist: (songId: string) => void;
  onQuickImportNewSongFiles: (files: FileList | File[]) => void;
  onQuickImportNativeFolder?: (folderPath: string) => void;
  onQuickImportNativeFiles?: (filePaths: string[]) => void;
  onOpenCreatePad?: () => void;
}

type SortKey = 'title' | 'recent' | 'bpm';

const SORT_LABELS: Record<SortKey, string> = {
  title: 'Nombre',
  recent: 'Recientes',
  bpm: 'BPM',
};

function songDurationSec(song: SongProject): number {
  return song.durationSec || ((song.totalBars || 24) * (song.beatsPerBar || 4) * 60) / (song.bpm || 120);
}

/** Explorador de canciones superpuesto: buscar en la biblioteca y añadir al setlist. */
export const SongPickerModal: React.FC<SongPickerModalProps> = ({
  songs,
  setlistIds,
  onClose,
  onAddToSetlist,
  onRemoveFromSetlist,
  onQuickImportNewSongFiles,
  onQuickImportNativeFolder,
  onQuickImportNativeFiles,
  onOpenCreatePad,
}) => {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('title');
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const librarySongs = useMemo(() => filterLibrarySongs(songs), [songs]);

  const visible = useMemo(() => {
    const filtered = filterSongs(librarySongs, query);
    filtered.sort((a, b) => {
      if (sort === 'recent') return (b.updatedAt || 0) - (a.updatedAt || 0);
      if (sort === 'bpm') return (a.bpm || 0) - (b.bpm || 0);
      return a.title.localeCompare(b.title, 'es', { sensitivity: 'base' });
    });
    return filtered;
  }, [librarySongs, query, sort]);

  const { shown, hasMore, remaining, showMore, sentinelRef } = useProgressiveList(visible, `${query}|${sort}`);

  const importFiles = () => {
    if (isDesktopApp()) {
      pickNativeFiles().then((paths) => {
        if (paths && paths.length > 0) onQuickImportNativeFiles?.(paths);
      });
      return;
    }
    pickAudioSources('files', filesInputRef.current, onQuickImportNewSongFiles);
  };

  const importFolder = () => {
    if (isDesktopApp()) {
      pickNativeFolder().then((folder) => {
        if (folder) onQuickImportNativeFolder?.(folder);
      });
      return;
    }
    pickAudioSources('folder', folderInputRef.current, onQuickImportNewSongFiles);
  };

  const inSetlistCount = songs.filter((s) => setlistIds.has(s.id)).length;

  return (
    <Dialog label="Añadir canciones al setlist" onClose={onClose} size="xl" dismissOnBackdrop className="lt-picker">
      <DialogHeader
        title="Añadir al setlist"
        description={
          <>
            {librarySongs.length === 1 ? '1 canción en la biblioteca' : `${librarySongs.length} canciones en la biblioteca`}
            {inSetlistCount > 0 && ` · ${inSetlistCount} en el setlist`}
          </>
        }
        onClose={onClose}
      />

        <div className="lt-picker-toolbar">
          <label className="lt-picker-search">
            <Search size={15} aria-hidden="true" />
            <input
              data-autofocus
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar por nombre, artista, tono o BPM"
              aria-label="Buscar canción"
            />
          </label>
          <div className="lt-picker-sort" role="group" aria-label="Ordenar por">
            {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
              <button
                key={key}
                type="button"
                className="lt-control"
                aria-pressed={sort === key}
                onClick={() => setSort(key)}
              >
                {SORT_LABELS[key]}
              </button>
            ))}
          </div>
        </div>

        <div className="lt-picker-list" role="list">
          {librarySongs.length === 0 ? (
            <div className="lt-picker-empty">
              <Music size={22} aria-hidden="true" />
              <p>Tu biblioteca está vacía. Importa los stems, una carpeta o añade una canción sin secuencia.</p>
            </div>
          ) : visible.length === 0 ? (
            <div className="lt-picker-empty">
              <Search size={22} aria-hidden="true" />
              <p>Ninguna canción coincide con «{query}».</p>
            </div>
          ) : (
            shown.map((song) => {
              const inSet = setlistIds.has(song.id);
              return (
                <div
                  key={song.id}
                  role="listitem"
                  className="lt-picker-row"
                  data-in-set={inSet || undefined}
                  draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/x-omnitracks-song-id', song.id)}
                >
                  <div className="lt-picker-row-main">
                    <span className="lt-picker-title" title={song.title}>{song.title}</span>
                    <span className="lt-picker-artist" title={song.artist}>{song.artist}</span>
                  </div>
                  <span className="lt-picker-meta">{song.keySignature}</span>
                  <span className="lt-picker-meta">{song.bpm} BPM</span>
                  <span className="lt-picker-meta">{formatMmSs(songDurationSec(song))}</span>
                  <span className="lt-picker-meta">{song.tracks.length}p</span>
                  {inSet ? (
                    <button
                      type="button"
                      className="lt-control lt-picker-action"
                      data-active
                      onClick={() => onRemoveFromSetlist(song.id)}
                      title="Quitar del setlist"
                    >
                      <Check size={14} /> En el setlist
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="lt-control lt-picker-action"
                      onClick={() => onAddToSetlist(song.id)}
                      title="Añadir al setlist"
                    >
                      <Plus size={14} /> Añadir
                    </button>
                  )}
                </div>
              );
            })
          )}
          {hasMore && (
            <div ref={sentinelRef} className="lt-list-more">
              <button type="button" className="lt-control" onClick={showMore}>Mostrar {Math.min(remaining, 40)} más ({remaining} sin mostrar)</button>
            </div>
          )}
        </div>

        <footer className="lt-picker-footer">
          <span>¿No está? Importa una nueva:</span>
          <button type="button" onClick={importFiles} className="lt-control" title="Selecciona los stems de una canción">
            <Upload size={14} /> Pistas
          </button>
          <button type="button" onClick={importFolder} className="lt-control" title="Selecciona una carpeta completa de stems">
            <FolderPlus size={14} /> Carpeta
          </button>
          {onOpenCreatePad && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenCreatePad();
              }}
              className="lt-control"
              title="Añadir una canción sin pistas (pad continuo de 12 notas y metrónomo)"
            >
              <Disc3 size={14} /> Canción sin secuencia
            </button>
          )}
          <button type="button" onClick={onClose} className="lt-primary lt-picker-done">Listo</button>
        </footer>

        <input
          ref={filesInputRef}
          type="file"
          multiple
          accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.aac,.webm,.opus,.aif,.aiff,.caf"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              const files = Array.from(e.target.files);
              e.target.value = '';
              onQuickImportNewSongFiles(files);
            }
          }}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          // @ts-expect-error webkitdirectory is standard across browsers
          webkitdirectory=""
          directory=""
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              const files = Array.from(e.target.files);
              e.target.value = '';
              onQuickImportNewSongFiles(files);
            }
          }}
        />
    </Dialog>
  );
};
