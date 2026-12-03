import React, { useId, useState } from 'react';
import { ChevronDown, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { MenuItem, MenuLabel, MenuSeparator, PopoverMenu } from '../../src/components/ui/Menu';
import type { RoutingProfile } from './routingModel';

interface Props {
  channels: number;
  profiles: RoutingProfile[];
  activeProfileId: string | null | undefined;
  defaultProfileName: string;
  dirty: boolean;
  busy: boolean;
  locked: boolean;
  hasIssues: boolean;
  canReset: boolean;
  onApplyProfile: (profile: RoutingProfile) => void;
  onSaveAsProfile: (name: string) => Promise<void>;
  onUpdateActiveProfile: () => Promise<void>;
  onDeleteProfile: (profileId: string) => Promise<void>;
  onSaveDeviceRouting: () => Promise<void>;
  onResetProposal: () => Promise<void>;
}

/**
 * Pie compacto del panel de ruteo: selector de perfiles reutilizables a la izquierda y botón «Guardar» a la derecha.
 * Reutiliza el `PopoverMenu` nativo de OmniTracks sin modales adicionales.
 */
export const RoutingProfileBar: React.FC<Props> = ({
  channels,
  profiles,
  activeProfileId,
  defaultProfileName,
  dirty,
  busy,
  locked,
  hasIssues,
  canReset,
  onApplyProfile,
  onSaveAsProfile,
  onUpdateActiveProfile,
  onDeleteProfile,
  onSaveDeviceRouting,
  onResetProposal,
}) => {
  const menuId = useId();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');

  const compatibleProfiles = profiles.filter((p) => p.channels === channels);
  const activeProfile = compatibleProfiles.find((p) => p.id === activeProfileId) ?? null;

  const hideMenu = () => {
    const el = document.getElementById(menuId) as (HTMLElement & { hidePopover?: () => void }) | null;
    el?.hidePopover?.();
  };

  const confirmNewProfile = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    await onSaveAsProfile(trimmed);
    setNewName('');
    setCreating(false);
  };

  if (creating) {
    return (
      <div className="flex items-center gap-2 pt-1">
        <input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void confirmNewProfile();
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              setCreating(false);
            }
          }}
          placeholder={`Ej. ${defaultProfileName}`}
          autoFocus
          className="flex-1 min-w-0 rounded-lg bg-studio-strip border border-studio-line px-2.5 py-1 text-xs text-neutral-100 focus:outline-none focus:border-studio-accent"
        />
        <button
          type="button"
          onClick={() => void confirmNewProfile()}
          disabled={busy || !newName.trim() || hasIssues}
          className="px-2.5 py-1 rounded-lg bg-neutral-100 text-neutral-950 text-xs font-semibold cursor-pointer disabled:opacity-40"
        >
          Guardar perfil
        </button>
        <button
          type="button"
          onClick={() => setCreating(false)}
          className="px-2 py-1 rounded-lg bg-neutral-800 hover:bg-neutral-700 text-xs text-neutral-300 cursor-pointer"
        >
          Cancelar
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-2 pt-1">
      <div className="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          popoverTarget={menuId}
          disabled={busy || locked}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-studio-strip hover:bg-neutral-800 border border-studio-line text-xs text-neutral-200 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed max-w-[240px]"
          title="Elegir, crear o administrar perfiles de ruteo"
        >
          <Save size={12} className="text-neutral-400 shrink-0" />
          <span className="truncate">
            Perfil: <strong className="font-medium text-neutral-100">{activeProfile ? activeProfile.name : 'Automático'}</strong>
          </span>
          <ChevronDown size={12} className="text-neutral-400 shrink-0" />
        </button>

        <PopoverMenu id={menuId} label="Perfiles de ruteo">
          <MenuLabel>Perfiles ({channels} salidas)</MenuLabel>
          {compatibleProfiles.length === 0 ? (
            <MenuItem label="Sin perfiles guardados aún" disabled onSelect={() => {}} />
          ) : (
            compatibleProfiles.map((profile) => (
              <MenuItem
                key={profile.id}
                label={profile.name}
                checked={profile.id === activeProfileId}
                onSelect={() => {
                  hideMenu();
                  onApplyProfile(profile);
                }}
              />
            ))
          )}
          <MenuSeparator />
          <MenuItem
            label="Guardar como perfil nuevo…"
            icon={Plus}
            disabled={hasIssues}
            onSelect={() => {
              hideMenu();
              setNewName(activeProfile ? `${activeProfile.name} copia` : defaultProfileName);
              setCreating(true);
            }}
          />
          {activeProfile && (
            <MenuItem
              label={`Actualizar «${activeProfile.name}»`}
              icon={Save}
              disabled={hasIssues}
              onSelect={() => {
                hideMenu();
                void onUpdateActiveProfile();
              }}
            />
          )}
          {activeProfile && (
            <MenuItem
              label={`Eliminar «${activeProfile.name}»`}
              icon={Trash2}
              danger
              onSelect={() => {
                hideMenu();
                void onDeleteProfile(activeProfile.id);
              }}
            />
          )}
          {canReset && (
            <>
              <MenuSeparator />
              <MenuItem
                label="Restablecer propuesta automática"
                icon={RotateCcw}
                onSelect={() => {
                  hideMenu();
                  void onResetProposal();
                }}
              />
            </>
          )}
        </PopoverMenu>
      </div>

      <button
        type="button"
        onClick={() => void onSaveDeviceRouting()}
        disabled={!dirty || busy || locked || hasIssues}
        className="px-3 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-medium cursor-pointer disabled:bg-studio-strip disabled:border-studio-line disabled:text-neutral-500 disabled:cursor-not-allowed transition-colors shrink-0"
      >
        Guardar ruteo
      </button>
    </div>
  );
};
