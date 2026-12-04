import { useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { projectSaves } from '../../src/storage/projectSaves';
import desktopPkg from '../package.json';

type Props = {
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  canUpdate: () => boolean;
  /** `false` en compilaciones portátiles sin canal de actualizaciones firmado. */
  enabled?: boolean;
};

export default function DesktopUpdates({ invoke, canUpdate, enabled = true }: Props) {
  const [version, setVersion] = useState<string | null>(null);
  const [downloaded, setDownloaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function advance() {
    if (busy || !enabled) return;
    if (!canUpdate()) {
      setMessage('Detén la reproducción antes de actualizar.');
      return;
    }
    setBusy(true);
    try {
      if (!version) {
        setMessage('Buscando actualizaciones…');
        const available = await invoke<string | null>('desktop_update_check');
        setVersion(available);
        setMessage(available ? `Disponible la versión v${available}.` : 'Ya tienes la versión más reciente.');
      } else if (!downloaded) {
        setMessage(`Descargando y verificando v${version}…`);
        await invoke('desktop_update_download', { version });
        setDownloaded(true);
        setMessage(`v${version} verificada. OmniTracks se cerrará al instalar.`);
      } else {
        setMessage('Cerrando servicios y abriendo el instalador…');
        // Instalar cierra la app: antes se guarda lo pendiente y Rust apaga el servidor LAN limpiamente.
        await projectSaves.flushAll();
        await invoke('desktop_update_install', { version });
      }
    } catch (error) {
      console.warn('[OmniTracks] Error al actualizar', error);
      setMessage('No se pudo completar la actualización. Comprueba Internet y vuelve a intentarlo.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Actualizaciones de escritorio"
      className="border-t border-studio-line pt-2.5 flex items-center justify-between gap-3 flex-wrap"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-xs text-neutral-300">
          <span className="font-medium">OmniTracks</span>
          <span className="font-mono text-[11px] text-neutral-500">v{desktopPkg.version}</span>
          {!enabled && (
            <span className="text-[11px] text-neutral-500">· versión portátil</span>
          )}
        </div>
        {message && (
          <p role="status" className="text-[11px] text-neutral-400 mt-0.5">
            {message}
          </p>
        )}
      </div>

      {enabled && (
        <button
          type="button"
          className={
            downloaded
              ? 'px-3 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors shrink-0'
              : 'px-3 py-1 rounded-lg bg-studio-strip hover:bg-neutral-800 border border-studio-line text-neutral-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors shrink-0'
          }
          disabled={busy}
          onClick={() => void advance()}
        >
          {version ? (
            <Download size={12} aria-hidden="true" />
          ) : (
            <RefreshCw size={12} className={busy ? 'animate-spin' : ''} aria-hidden="true" />
          )}
          <span>
            {downloaded ? `Cerrar e instalar v${version}` : version ? `Descargar v${version}` : 'Buscar actualizaciones'}
          </span>
        </button>
      )}
    </section>
  );
}
