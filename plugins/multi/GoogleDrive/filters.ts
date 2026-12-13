import { Filters, FilterTypes } from '@libs/filterInputs';

import { PRESET_FILTER } from './presets';

export default {
  preset: PRESET_FILTER,
  folderUrl: {
    type: FilterTypes.TextInput,
    label: 'Link hoặc ID thư mục Google Drive (ghi đè cài đặt mặc định)',
    value: '',
  },
  itemType: {
    type: FilterTypes.Picker,
    label: 'Loại mục hiển thị',
    value: 'all',
    options: [
      {
        label: 'Tất cả (Thư mục truyện + .txt/.html/Docs/.docx/.epub/.pdf)',
        value: 'all',
      },
      { label: 'Chỉ Thư mục con (Mỗi thư mục = 1 truyện)', value: 'folders' },
      {
        label:
          'Chỉ File trực tiếp (.txt / .md / .html / Docs / .docx / .epub / .pdf)',
        value: 'files',
      },
    ],
  },
  sortBy: {
    type: FilterTypes.Picker,
    label: 'Sắp xếp',
    value: 'name_asc',
    options: [
      { label: 'Tên A → Z (Tự nhiên)', value: 'name_asc' },
      { label: 'Tên Z → A', value: 'name_desc' },
      { label: 'Mới sửa đổi nhất (Cần API Key/Token)', value: 'modified_desc' },
    ],
  },
} satisfies Filters;
