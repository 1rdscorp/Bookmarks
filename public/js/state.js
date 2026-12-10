// Shared application object. app.js fills in the methods; views import it
// so they can call back into the app without circular import problems.
export const app = {
  state: {
    status: null,
    user: null,
    module: 'bookmarks',
    view: { kind: 'folder', folderId: null },
    folders: [],
    publicSection: false,
    tags: [],
    items: [],
    stats: null,
    selection: new Set(),
    lastClicked: null,
    sidebarTab: 'folders',
    searchScope: 'module',
    loading: false,
  },
};

export const FOLDER_COLORS = [
  { id: '', label: 'Default', css: '#d9d9d9' },
  { id: 'yellow', label: 'Yellow', css: '#f2cf1f' },
  { id: 'orange', label: 'Orange', css: '#f39c26' },
  { id: 'red', label: 'Red', css: '#e53935' },
  { id: 'pink', label: 'Pink', css: '#ec5f9a' },
  { id: 'purple', label: 'Purple', css: '#9a6ee0' },
  { id: 'blue', label: 'Blue', css: '#2b9fe6' },
  { id: 'teal', label: 'Teal', css: '#1fb5a6' },
  { id: 'green', label: 'Green', css: '#44c548' },
  { id: 'gray', label: 'Gray', css: '#8a8f96' },
];
