import { Filters, FilterTypes } from '@libs/filterInputs';

import { PRESET_FILTER } from './presets';

export default {
  preset: PRESET_FILTER,
  folderUrl: {
    type: FilterTypes.TextInput,
    label: 'Link hoặc ID thư mục Google Drive (ghi đè cài đặt mặc định)',
    value: '',
  },
  groupBy: {
    type: FilterTypes.Picker,
    label: 'Cách hiển thị đầu truyện',
    value: 'folders',
    options: [
      {
        label: '📄 Mỗi file là 1 đầu truyện (Quét tất cả thư mục con)',
        value: 'files',
      },
      {
        label: '📁 Mỗi thư mục cấp 1 là 1 đầu truyện (Gom file trong thư mục)',
        value: 'folders',
      },
    ],
  },
  itemType: {
    type: FilterTypes.Picker,
    label: 'Lọc định dạng file',
    value: 'all',
    options: [
      {
        label: 'Tất cả (.epub, .pdf, Google Docs, .docx, .txt, .html)',
        value: 'all',
      },
      { label: 'Chỉ file .epub', value: 'epub' },
      { label: 'Chỉ file .pdf', value: 'pdf' },
      { label: 'Chỉ Google Docs / .docx / .txt / .html', value: 'docs' },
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
