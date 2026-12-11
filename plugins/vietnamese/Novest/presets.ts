import { Filter, FilterTypes } from '@libs/filterInputs';
import { storage } from '@libs/storage';

const KEY_LAST_FILTER = '__saved_filter_last';
const KEY_PRESET_PREFIX = '__saved_filter_preset_';
const KEY_LAST_SEARCH = '__saved_search_last';

export const PRESET_FILTER: Filter<FilterTypes.Picker> = {
  type: FilterTypes.Picker,
  label: '📌 Preset / Bộ lọc & Tìm kiếm đã lưu',
  value: 'current',
  options: [
    { label: 'Dùng bộ lọc đang chọn (Tự nhớ gần nhất)', value: 'current' },
    { label: '⏱️ Khôi phục bộ lọc gần nhất (Last Filter)', value: 'last' },
    { label: '⭐ Tải Filter Preset 1', value: 'load_1' },
    { label: '⭐ Tải Filter Preset 2', value: 'load_2' },
    { label: '⭐ Tải Filter Preset 3', value: 'load_3' },
    { label: '💾 Lưu bộ lọc hiện tại → Preset 1', value: 'save_1' },
    { label: '💾 Lưu bộ lọc hiện tại → Preset 2', value: 'save_2' },
    { label: '💾 Lưu bộ lọc hiện tại → Preset 3', value: 'save_3' },
    { label: '🔎 Chạy tìm kiếm gần nhất (Last Search)', value: 'search_last' },
    { label: '🔎 Chạy Saved Search 1', value: 'search_1' },
    { label: '🔎 Chạy Saved Search 2', value: 'search_2' },
    { label: '🔎 Chạy Saved Search 3', value: 'search_3' },
  ],
};

export const SAVED_SEARCH_SETTINGS = {
  savedSearch1: {
    value: '',
    label: 'Saved Search 1 (gõ #1 để tìm, #save1 <từ khóa> để lưu)',
    type: 'Text' as const,
  },
  savedSearch2: {
    value: '',
    label: 'Saved Search 2 (gõ #2 để tìm, #save2 <từ khóa> để lưu)',
    type: 'Text' as const,
  },
  savedSearch3: {
    value: '',
    label: 'Saved Search 3 (gõ #3 để tìm, #save3 <từ khóa> để lưu)',
    type: 'Text' as const,
  },
};

type SavedSnapshot = Record<string, { type: FilterTypes; value: unknown }>;

function readJson<T>(key: string): T | null {
  const raw = storage.get(key);
  if (!raw) return null;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return null;
}

function getSavedSearchSlot(slot: '1' | '2' | '3'): string {
  const val = storage.get(`savedSearch${slot}`);
  return typeof val === 'string' ? val.trim() : '';
}

function snapshotFilters(applied: unknown): SavedSnapshot {
  const out: SavedSnapshot = {};
  if (!applied || typeof applied !== 'object') return out;
  for (const [k, v] of Object.entries(applied as Record<string, unknown>)) {
    if (k === 'preset' || !v || typeof v !== 'object') continue;
    const entry = v as { type?: FilterTypes; value?: unknown };
    if (entry.type !== undefined) {
      out[k] = { type: entry.type, value: entry.value };
    }
  }
  return out;
}

export type PresetResolution<TValues> =
  | { kind: 'filters'; filters: TValues | undefined }
  | { kind: 'search'; query: string };

export function resolvePresetOrFilters<TValues>(
  pageNo: number,
  applied: TValues | undefined,
  showLatestNovels?: boolean,
): PresetResolution<TValues> {
  if (showLatestNovels || !applied) {
    return { kind: 'filters', filters: applied };
  }

  const presetVal = (
    applied as Record<string, { value?: unknown } | undefined>
  ).preset?.value;
  const mode = typeof presetVal === 'string' ? presetVal : 'current';

  if (mode === 'search_last') {
    const q = storage.get(KEY_LAST_SEARCH);
    const query = typeof q === 'string' ? q.trim() : '';
    if (!query) {
      throw new Error(
        'Chưa có lịch sử tìm kiếm gần nhất. Hãy tìm một truyện bất kỳ trước.',
      );
    }
    return { kind: 'search', query };
  }

  const searchSlotMatch = mode.match(/^search_([123])$/);
  if (searchSlotMatch) {
    const slot = searchSlotMatch[1] as '1' | '2' | '3';
    const query = getSavedSearchSlot(slot);
    if (!query) {
      throw new Error(
        `Saved Search ${slot} đang trống. Gõ "#save${slot} <từ khóa>" vào ô tìm kiếm hoặc điền trong Cài đặt plugin.`,
      );
    }
    return { kind: 'search', query };
  }

  if (mode === 'last') {
    const saved = readJson<SavedSnapshot>(KEY_LAST_FILTER);
    if (!saved || Object.keys(saved).length === 0) {
      throw new Error(
        'Chưa có bộ lọc gần nhất được lưu. Hãy chọn bộ lọc và duyệt trang 1 lần trước.',
      );
    }
    return {
      kind: 'filters',
      filters: { ...(applied as object), ...saved } as TValues,
    };
  }

  const loadMatch = mode.match(/^load_([123])$/);
  if (loadMatch) {
    const slot = loadMatch[1];
    const saved = readJson<SavedSnapshot>(`${KEY_PRESET_PREFIX}${slot}`);
    if (!saved || Object.keys(saved).length === 0) {
      throw new Error(
        `Filter Preset ${slot} đang trống. Hãy chọn các bộ lọc bạn muốn, chọn "💾 Lưu bộ lọc hiện tại → Preset ${slot}" rồi bấm Áp dụng.`,
      );
    }
    return {
      kind: 'filters',
      filters: { ...(applied as object), ...saved } as TValues,
    };
  }

  const snap = snapshotFilters(applied);
  const saveMatch = mode.match(/^save_([123])$/);
  if (saveMatch) {
    const slot = saveMatch[1];
    storage.set(`${KEY_PRESET_PREFIX}${slot}`, JSON.stringify(snap));
  }

  if (pageNo === 1 && Object.keys(snap).length > 0) {
    storage.set(KEY_LAST_FILTER, JSON.stringify(snap));
  }

  return { kind: 'filters', filters: applied };
}

export function resolveSavedSearchCommand(
  rawQuery: string,
  pageNo: number,
): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';

  const saveCmd = trimmed.match(/^(?:#save([123])\s+|save([123]):\s*)(.+)$/i);
  if (saveCmd) {
    const slot = (saveCmd[1] || saveCmd[2]) as '1' | '2' | '3';
    const actual = saveCmd[3].trim();
    if (actual) {
      storage.set(`savedSearch${slot}`, actual);
      storage.set(KEY_LAST_SEARCH, actual);
    }
    return actual;
  }

  if (/^#last$/i.test(trimmed)) {
    const q = storage.get(KEY_LAST_SEARCH);
    const query = typeof q === 'string' ? q.trim() : '';
    if (!query) {
      throw new Error('Chưa có lịch sử tìm kiếm gần nhất.');
    }
    return query;
  }

  const slotCmd = trimmed.match(/^#([123])$/);
  if (slotCmd) {
    const slot = slotCmd[1] as '1' | '2' | '3';
    const query = getSavedSearchSlot(slot);
    if (!query) {
      throw new Error(
        `Saved Search ${slot} đang trống. Gõ "#save${slot} <từ khóa>" để lưu.`,
      );
    }
    return query;
  }

  if (pageNo === 1) {
    storage.set(KEY_LAST_SEARCH, trimmed);
  }
  return trimmed;
}
