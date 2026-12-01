interface LocationLink {
  id: string;
  parentId: string | null;
}

type HierarchyChange = { kind: 'removeLocation' } | { kind: 'moveLocation'; parentId: string };

export function checkHierarchyChange(
  locations: readonly LocationLink[], locationId: string, change: HierarchyChange,
): 'allowed' | 'conflict' | 'unavailable' {
  const target = locationId.toLowerCase();
  const byId = new Map(locations.map((location) => [location.id.toLowerCase(), location]));
  const location = byId.get(target);
  if (!location) return 'unavailable';
  if (location.parentId === null) return 'conflict';

  if (change.kind === 'removeLocation') {
    return locations.some(({ parentId }) => parentId?.toLowerCase() === target) ? 'conflict' : 'allowed';
  }

  let ancestor = byId.get(change.parentId.toLowerCase());
  if (!ancestor) return 'unavailable';
  const visited = new Set([target]);
  while (ancestor) {
    const id = ancestor.id.toLowerCase();
    if (visited.has(id)) return 'conflict';
    if (ancestor.parentId === null) return 'allowed';
    visited.add(id);
    ancestor = byId.get(ancestor.parentId.toLowerCase());
  }
  return 'conflict';
}
