import type { PermissionId } from './permissions';

// Le petit point des autorisations : il s'allume pour une autorisation manquante que l'on n'a pas encore vue
// dans la page Autorisations. L'ouvrir le fait disparaître ; il revient seulement si une AUTRE autorisation
// vient à manquer. Une autorisation donnée sort de la liste des vues : si elle manque de nouveau plus tard,
// le point revient pour elle.

// Les autorisations vues qui manquent toujours (celles données entre-temps sont oubliées).
export function keepSeen(seen: readonly PermissionId[], missing: readonly PermissionId[]): PermissionId[] {
  return seen.filter((id) => missing.includes(id));
}

// Une autorisation manque sans avoir été vue : le point s'affiche.
export function hasUnseen(missing: readonly PermissionId[], seen: readonly PermissionId[]): boolean {
  return missing.some((id) => !seen.includes(id));
}

export function parseSeen(value: string | null): PermissionId[] {
  return (value ?? '').split(',').filter(Boolean) as PermissionId[];
}
