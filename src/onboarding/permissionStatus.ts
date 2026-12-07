import { useSyncExternalStore } from 'react';

import { getSetting, setSetting } from '../chat/database';
import { log } from '../log';
import { hasUnseen, keepSeen, parseSeen } from './permissionDot';
import { PermissionId, PERMISSIONS, PermissionState } from './permissions';

// Il manque une autorisation recommandée ? Jamais d'alerte : seulement un petit point discret sur l'onglet
// Profil et sur la ligne « Autorisations », qui s'efface une fois la page vue (règles dans permissionDot.ts).
const SEEN_KEY = 'permissions_seen';
let missing: PermissionId[] = [];
// Lue en base au premier besoin : la base s'ouvre avec l'identité, après le chargement de ce module.
let seen: PermissionId[] | null = null;
let dot = false;
const listeners = new Set<() => void>();

function readSeen(): PermissionId[] {
  if (seen === null) {
    try {
      seen = parseSeen(getSetting(SEEN_KEY));
    } catch (e) {
      log.warn('autorisations', e);
      return [];
    }
  }
  return seen;
}

function writeSeen(next: PermissionId[]) {
  const current = readSeen();
  if (next.length === current.length && next.every((id) => current.includes(id))) return;
  seen = next;
  try {
    setSetting(SEEN_KEY, next.length > 0 ? next.join(',') : null);
  } catch (e) {
    log.warn('autorisations', e);
  }
}

function refreshDot() {
  const next = hasUnseen(missing, readSeen());
  if (next === dot) return;
  dot = next;
  listeners.forEach((listener) => listener());
}

// Les autorisations recommandées qui manquent, d'après un relevé de checkPermissions.
export function missingOf(states: Partial<Record<PermissionId, PermissionState>>): PermissionId[] {
  return PERMISSIONS.filter((id) => states[id] !== 'granted');
}

export function setMissingPermissions(ids: PermissionId[]) {
  missing = ids;
  writeSeen(keepSeen(readSeen(), ids));
  refreshDot();
}

// La page Autorisations est ouverte (ou la prise en main finie) : ce qui manque est vu, le point s'efface.
export function markPermissionsSeen() {
  writeSeen([...missing]);
  refreshDot();
}

export function usePermissionsMissing() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => dot,
  );
}
