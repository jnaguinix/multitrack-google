import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, Check, Info, Play, Plus, X } from 'lucide-react';
import { MenuItem, MenuLabel, MenuSeparator, PopoverMenu } from '../../src/components/ui/Menu';
import {
  CUE_CATEGORIES,
  MUSIC_CATEGORIES,
  assignCategoryToBlock,
  canPairBlockWithNext,
  categoryMeta,
  findCategoryBlockIndex,
  formatBlockLabel,
  isCueCategory,
  removeCategoryFromBlock,
  slugifyProfileId,
  toggleBlockStereo,
  validateInstrumentRouting,
  type InstrumentRoutingConfig,
  type OutputBlock,
  type RouteCategory,
  type RoutingInfo,
  type RoutingProfile,
} from './routingModel';
import { RoutingProfileBar } from './RoutingProfileBar';

type Invoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

interface Props {
  invoke: Invoke | undefined;
  /** Controlador de audio elegido en Ajustes (`WASAPI`, `ASIO`, etc.). */
  host?: string;
  /** Dispositivo elegido en Ajustes de audio (`null` = el predeterminado de Windows). */
  deviceName: string | null;
  /** Mientras suena no se puede cambiar el ruteo. */
  isPlaying: boolean;
  /** Reproduce tono de prueba en `[ch]` (Mono) o barrido L→R en `[chL, chR]` (Estéreo). */
  onTestOutput: (channels: number[]) => void;
  /** Canal actualmente en prueba (`null` si no hay tono sonando). */
  testingChannel: number | null;
  /** Cuando se incrusta dentro de la página «Salidas», omite el título y divisor superiores duplicados. */
  embedded?: boolean;
}

/**
 * Ruteo modular de salidas por categoría de instrumento:
 * - Bloques dinámicos Mono / Estéreo adaptados a cualquier cantidad de canales.
 * - Etiquetas compactas con pertenencia única (agregar en una salida mueve desde otra).
 * - Comodín «Resto de música» para que ningún instrumento quede mudo por descuido.
 * - Protección anti-click en salidas de música y perfiles reutilizables por interfaz.
 */
export const AudioRoutingPanel: React.FC<Props> = ({
  invoke,
  host,
  deviceName,
  isPlaying,
  onTestOutput,
  testingChannel,
  embedded = false,
}) => {
  const baseId = useId();
  const [info, setInfo] = useState<RoutingInfo | null>(null);
  const [draft, setDraft] = useState<InstrumentRoutingConfig | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!invoke) return;
    try {
      const res = await invoke<RoutingInfo>('audio_get_routing', { host, deviceName });
      setInfo(res);
      setDraft(res.config);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [invoke, host, deviceName]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = useMemo(
    () => Boolean(info && draft && JSON.stringify(info.config) !== JSON.stringify(draft)),
    [info, draft]
  );
  const liveIssues = useMemo(
    () => (info && draft ? validateInstrumentRouting(draft, info.channels) : []),
    [info, draft]
  );

  const saveConfig = async (configToSave: InstrumentRoutingConfig, okMessage: string) => {
    if (!invoke) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const res = await invoke<RoutingInfo>('audio_set_routing', { host, deviceName, config: configToSave });
      setInfo(res);
      if (res.valid) {
        setDraft(res.config);
        setMessage(okMessage);
        window.dispatchEvent(new CustomEvent('omnitracks:audio-changed'));
      } else {
        setError(res.issues.join(' '));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (!invoke) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const res = await invoke<RoutingInfo>('audio_reset_routing', { host, deviceName });
      setInfo(res);
      setDraft(res.config);
      setMessage('Propuesta automática restablecida.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveAsProfile = async (name: string) => {
    if (!invoke || !draft || !info) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const existingIds = new Set(info.profiles.map((p) => p.id));
      let id = slugifyProfileId(name);
      let n = 2;
      while (existingIds.has(id)) {
        id = `${slugifyProfileId(name)}-${n++}`;
      }
      const profile: RoutingProfile = {
        id,
        name,
        channels: info.channels,
        blocks: draft.blocks,
        allowMixed: draft.allowMixed,
      };
      const profiles = await invoke<RoutingProfile[]>('audio_save_routing_profile', { profile });
      const nextCfg: InstrumentRoutingConfig = { ...draft, custom: true, activeProfileId: id };
      setInfo((prev) => (prev ? { ...prev, profiles } : prev));
      setDraft(nextCfg);
      await saveConfig(nextCfg, `Perfil «${name}» guardado y aplicado.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const updateActiveProfile = async () => {
    if (!invoke || !draft || !info || !draft.activeProfileId) return;
    const current = info.profiles.find((p) => p.id === draft.activeProfileId);
    if (!current) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const profile: RoutingProfile = {
        ...current,
        channels: info.channels,
        blocks: draft.blocks,
        allowMixed: draft.allowMixed,
      };
      const profiles = await invoke<RoutingProfile[]>('audio_save_routing_profile', { profile });
      setInfo((prev) => (prev ? { ...prev, profiles } : prev));
      await saveConfig(draft, `Perfil «${current.name}» actualizado.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const deleteProfile = async (profileId: string) => {
    if (!invoke || !draft) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const profiles = await invoke<RoutingProfile[]>('audio_delete_routing_profile', { profileId });
      setInfo((prev) => (prev ? { ...prev, profiles } : prev));
      if (draft.activeProfileId === profileId) {
        setDraft({ ...draft, activeProfileId: null });
      }
      setMessage('Perfil eliminado.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!info || !draft) {
    return error ? <p className="text-xs text-red-400">{error}</p> : null;
  }

  const noDevice = !info.deviceFound;
  const issues = dirty ? liveIssues : info.issues;
  const locked = isPlaying || noDevice;
  const hasMixedIssue = issues.some((m) => m.includes('mezcla'));
  const showAllowMixed = info.channels === 1 || draft.allowMixed || hasMixedIssue;

  const shortDeviceName = (deviceName || 'Interfaz').replace(/\s*\(.*?\)\s*/g, '').trim() || 'Mi interfaz';

  const closePopover = (id: string) => {
    const el = document.getElementById(id) as (HTMLElement & { hidePopover?: () => void }) | null;
    el?.hidePopover?.();
  };

  const renderBlock = (block: OutputBlock, blockIndex: number) => {
    const stereo = block.channels.length === 2;
    const canToggleMode = stereo || canPairBlockWithNext(draft, blockIndex);
    const isTesting = testingChannel !== null && block.channels.includes(testingChannel);
    const menuId = `${baseId}-add-${blockIndex}`;

    return (
      <li
        key={block.channels.join('-')}
        className="rounded-xl bg-studio-strip/70 border border-neutral-800/90 px-3 py-2 space-y-1.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-semibold text-neutral-100 tabular-nums">
              {formatBlockLabel(block)}
            </span>
            {canToggleMode ? (
              <button
                type="button"
                disabled={locked}
                onClick={() => setDraft((d) => (d ? toggleBlockStereo(d, blockIndex) : d))}
                title={
                  stereo
                    ? 'Separar en dos salidas Mono independientes'
                    : `Agrupar con Salida ${block.channels[0] + 2} en Estéreo`
                }
                className="text-[11px] px-1.5 py-0.5 rounded-md bg-neutral-900/90 hover:bg-neutral-800 border border-neutral-800 text-neutral-300 hover:text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {stereo ? 'Estéreo' : 'Mono'}
              </button>
            ) : (
              <span className="text-[11px] text-neutral-400">{stereo ? 'Estéreo' : 'Mono'}</span>
            )}
          </div>

          <button
            type="button"
            onClick={() => onTestOutput(block.channels)}
            disabled={noDevice || testingChannel !== null}
            title={
              stereo
                ? `Probar ${formatBlockLabel(block)} (barrido Izq. → Der.)`
                : `Tono de prueba en ${formatBlockLabel(block)}`
            }
            className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-neutral-800/80 hover:bg-neutral-700 text-xs text-neutral-200 cursor-pointer disabled:opacity-40 transition-colors"
          >
            <Play size={10} className={isTesting ? 'animate-pulse text-amber-400' : ''} />
            Probar
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {block.items.map((cat) => {
            const meta = categoryMeta(cat);
            const cue = isCueCategory(cat);
            return (
              <span
                key={cat}
                title={meta.hint ?? meta.label}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  cue
                    ? 'bg-violet-500/12 border-violet-400/35 text-violet-200'
                    : 'bg-teal-500/12 border-teal-400/30 text-teal-100'
                }`}
              >
                <span>{meta.label}</span>
                {!locked && (
                  <button
                    type="button"
                    aria-label={`Quitar ${meta.label} de ${formatBlockLabel(block)}`}
                    onClick={() => setDraft((d) => (d ? removeCategoryFromBlock(d, blockIndex, cat) : d))}
                    className="opacity-65 hover:opacity-100 cursor-pointer rounded-sm p-0.5 -mr-1"
                  >
                    <X size={10} />
                  </button>
                )}
              </span>
            );
          })}

          {!locked && (
            <>
              <button
                type="button"
                popoverTarget={menuId}
                className="inline-flex items-center gap-1 rounded-md border border-dashed border-neutral-700 hover:border-neutral-500 bg-neutral-900/70 hover:bg-neutral-800/90 px-2 py-0.5 text-[11px] text-neutral-300 hover:text-white cursor-pointer transition-colors"
              >
                <Plus size={10} />
                Agregar
              </button>
              <PopoverMenu id={menuId} label={`Agregar a ${formatBlockLabel(block)}`}>
                <MenuLabel>Instrumentos</MenuLabel>
                {MUSIC_CATEGORIES.map((meta) => {
                  const ownerIdx = findCategoryBlockIndex(draft, meta.id);
                  const alreadyHere = ownerIdx === blockIndex;
                  const suffix =
                    ownerIdx >= 0 && !alreadyHere
                      ? ` · ${formatBlockLabel(draft.blocks[ownerIdx])}`
                      : '';
                  return (
                    <MenuItem
                      key={meta.id}
                      label={`${meta.label}${suffix}`}
                      checked={alreadyHere}
                      disabled={alreadyHere}
                      title={meta.hint}
                      onSelect={() => {
                        closePopover(menuId);
                        setDraft((d) => (d ? assignCategoryToBlock(d, blockIndex, meta.id) : d));
                      }}
                    />
                  );
                })}
                <MenuSeparator />
                <MenuLabel>Auriculares (Cue)</MenuLabel>
                {CUE_CATEGORIES.map((meta) => {
                  const ownerIdx = findCategoryBlockIndex(draft, meta.id);
                  const alreadyHere = ownerIdx === blockIndex;
                  const suffix =
                    ownerIdx >= 0 && !alreadyHere
                      ? ` · ${formatBlockLabel(draft.blocks[ownerIdx])}`
                      : '';
                  return (
                    <MenuItem
                      key={meta.id}
                      label={`${meta.label}${suffix}`}
                      checked={alreadyHere}
                      disabled={alreadyHere}
                      title={meta.hint}
                      onSelect={() => {
                        closePopover(menuId);
                        setDraft((d) => (d ? assignCategoryToBlock(d, blockIndex, meta.id) : d));
                      }}
                    />
                  );
                })}
              </PopoverMenu>
            </>
          )}
        </div>
      </li>
    );
  };

  return (
    <section
      className={embedded ? 'space-y-3' : 'space-y-2 border-t border-neutral-800 pt-2.5'}
      aria-label="Ruteo de salidas"
    >
      {!embedded && (
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-neutral-100">Ruteo de salidas</h3>
          <span className="text-[11px] text-neutral-400 tabular-nums">
            {info.channels} {info.channels === 1 ? 'salida disponible' : 'salidas disponibles'}
          </span>
        </div>
      )}

      {info.stale && (
        <p className="flex items-start gap-1.5 text-xs text-amber-300">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          Había un ruteo guardado para otra cantidad de canales. Se propone uno nuevo para esta interfaz.
        </p>
      )}

      <ul className="space-y-1.5" aria-label="Bloques de salida">
        {draft.blocks.map(renderBlock)}
      </ul>

      {showAllowMixed && (
        <label className="flex items-center gap-1.5 text-xs text-neutral-400 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={draft.allowMixed}
            disabled={locked}
            onChange={(e) => setDraft((d) => (d ? { ...d, allowMixed: e.target.checked, custom: true } : d))}
            className="rounded border-neutral-700 bg-neutral-900 cursor-pointer"
          />
          Permitir mezclar música con click, guía o monitor en la misma salida (llegaría al público)
        </label>
      )}

      {issues.length > 0 ? (
        <ul className="space-y-0.5" role="alert">
          {issues.map((m) => (
            <li key={m} className="flex items-start gap-1.5 text-xs text-red-400">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              {m}
            </li>
          ))}
        </ul>
      ) : (
        <p className="flex items-center gap-1.5 text-[11px] text-emerald-400">
          <Check size={12} className="shrink-0" />
          Ruteo válido{info.saved ? ' · guardado para esta interfaz' : ' · propuesta automática'}
        </p>
      )}
      {error && !issues.length && <p className="text-xs text-red-400">{error}</p>}
      {message && <p className="text-xs text-neutral-300">{message}</p>}
      {isPlaying && (
        <p className="text-[11px] text-neutral-400">Detén la reproducción para modificar las salidas.</p>
      )}

      <RoutingProfileBar
        channels={info.channels}
        profiles={info.profiles}
        activeProfileId={draft.activeProfileId}
        defaultProfileName={shortDeviceName}
        dirty={dirty}
        busy={busy}
        locked={locked}
        hasIssues={liveIssues.length > 0}
        canReset={info.saved || dirty}
        onApplyProfile={(profile) => {
          setDraft({
            channels: profile.channels,
            blocks: profile.blocks.map((b) => ({ channels: [...b.channels], items: [...b.items] })),
            allowMixed: profile.allowMixed,
            custom: true,
            activeProfileId: profile.id,
          });
          setMessage(`Perfil «${profile.name}» cargado. Pulsa «Guardar» para aplicarlo.`);
        }}
        onSaveAsProfile={saveAsProfile}
        onUpdateActiveProfile={updateActiveProfile}
        onDeleteProfile={deleteProfile}
        onSaveDeviceRouting={() => saveConfig(draft, 'Ruteo guardado para esta interfaz.')}
        onResetProposal={reset}
      />

      <details className="text-[11px] text-neutral-400">
        <summary className="cursor-pointer select-none flex items-center gap-1.5 w-fit">
          <Info size={12} /> {info.host.toUpperCase() === 'ASIO' ? 'Qué canales ve ASIO' : 'Qué canales ve Windows'}
        </summary>
        <ul className="mt-1 space-y-1 list-disc pl-5">
          {info.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </details>
    </section>
  );
};
