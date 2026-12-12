/**
 * Settings → Appearance: font, text size and folder icon size. The choices
 * here must match the ones the server accepts (server/routes/auth.js).
 */

/** Fonts that come with Windows, each with look-alikes for other systems. */
export const FONTS = [
  { id: 'default', label: 'Standard', stack: null },
  { id: 'segoe', label: 'Segoe UI', stack: "'Segoe UI', system-ui, -apple-system, 'Helvetica Neue', Arial, sans-serif" },
  { id: 'arial', label: 'Arial', stack: "Arial, 'Helvetica Neue', Helvetica, 'Liberation Sans', sans-serif" },
  { id: 'calibri', label: 'Calibri', stack: "Calibri, Carlito, 'Segoe UI', Arial, sans-serif" },
  { id: 'verdana', label: 'Verdana', stack: "Verdana, 'DejaVu Sans', Geneva, sans-serif" },
  { id: 'tahoma', label: 'Tahoma', stack: "Tahoma, 'DejaVu Sans', Geneva, Verdana, sans-serif" },
  { id: 'trebuchet', label: 'Trebuchet MS', stack: "'Trebuchet MS', 'Lucida Grande', 'DejaVu Sans', sans-serif" },
  { id: 'georgia', label: 'Georgia', stack: "Georgia, 'DejaVu Serif', 'Times New Roman', serif" },
  { id: 'times', label: 'Times New Roman', stack: "'Times New Roman', Times, 'Liberation Serif', serif" },
  { id: 'consolas', label: 'Consolas', stack: "Consolas, 'DejaVu Sans Mono', Menlo, 'Courier New', monospace" },
];

/** Text size, in percent of the standard size. */
export const TEXT_SIZES = [
  { value: 90, label: 'Small' },
  { value: 100, label: 'Standard' },
  { value: 115, label: 'Large' },
  { value: 130, label: 'Extra large' },
  { value: 150, label: 'Huge' },
];

/** Size of the folder icons in the left sidebar, in pixels. */
export const FOLDER_ICON_SIZES = [
  { value: 15, label: 'Small' },
  { value: 18, label: 'Medium' },
  { value: 22, label: 'Large' },
  { value: 28, label: 'Extra large' },
];

/** Show the app with these settings (also used to preview them). */
export function applyAppearance(settings = {}) {
  const root = document.documentElement.style;
  const font = FONTS.find((f) => f.id === settings.fontFamily);
  if (font?.stack) root.setProperty('--font', font.stack);
  else root.removeProperty('--font');
  const size = TEXT_SIZES.some((t) => t.value === settings.fontSize) ? settings.fontSize : 100;
  root.setProperty('--fs', String(size / 100));
  const iconSize = FOLDER_ICON_SIZES.some((t) => t.value === settings.folderIconSize) ? settings.folderIconSize : 15;
  root.setProperty('--folder-icon', `${iconSize}px`);
}
