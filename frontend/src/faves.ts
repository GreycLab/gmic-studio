export interface FaveEntry {
  id: string;
  name: string;
  query: string;
}

const STORAGE_KEY = 'gmic_studio_faves';
const LEGACY_STORAGE_KEYS = ['gmic_web_faves', 'gmic_online_faves'];

function validateFavesArray(parsed: unknown): FaveEntry[] {
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (x): x is FaveEntry =>
      Boolean(x) &&
      typeof x.id === 'string' &&
      typeof x.name === 'string' &&
      typeof x.query === 'string' &&
      x.query.length > 0
  );
}

export function loadFaves(): FaveEntry[] {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      return validateFavesArray(JSON.parse(stored));
    }
    for (const legacyKey of LEGACY_STORAGE_KEYS) {
      const legacy = localStorage.getItem(legacyKey);
      if (legacy) {
        const migrated = validateFavesArray(JSON.parse(legacy));
        if (migrated.length > 0) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
        }
        localStorage.removeItem(legacyKey);
        return migrated;
      }
    }
    return [];
  } catch {
    return [];
  }
}

export function saveFaves(faves: FaveEntry[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(faves));
  } catch {
    // Storage quota exceeded
  }
}
