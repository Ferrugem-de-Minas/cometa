// Cometa light theme.
const background = {
  default: '#f6f8fb',
  success: '#2f9e57',
  notice: '#b88a00',
  warning: '#d27a1f',
  danger: '#d64553',
  surprise: '#0f9e86',
  info: '#3f6ad8',
};

export default {
  name: 'cometa-light',
  displayName: 'Cometa Claro',
  theme: {
    background,
    foreground: { default: '#2b3140' },
    highlight: { default: '#7b8394' },
    styles: {
      appHeader: { background: { default: '#eef2f7' } },
      sidebar: {
        background: { ...background, default: '#eef2f7' },
        foreground: { default: '#2b3140' },
      },
      sidebarHeader: {
        background: { default: '#0f9e86' },
        foreground: { default: '#ffffff' },
      },
      pane: { background: { ...background, default: '#ffffff' } },
      paneHeader: { background: { ...background, default: '#f6f8fb' } },
      dialog: { background: { default: '#ffffff' } },
      transparentOverlay: {
        background: { default: 'rgba(230, 236, 245, 0.85)' },
        foreground: { default: '#2b3140' },
      },
      link: { foreground: { default: '#0f9e86' } },
    },
  },
};
