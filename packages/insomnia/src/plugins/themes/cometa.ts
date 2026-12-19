// Cometa's default dark theme (navy background, teal accent, amber highlights).
const background = {
  default: '#171a21',
  success: '#56d27a',
  notice: '#ffcf5c',
  warning: '#ffb547',
  danger: '#ff6b7a',
  surprise: '#1fd1b2',
  info: '#7aa2ff',
};

export default {
  name: 'cometa',
  displayName: 'Cometa',
  theme: {
    background,
    foreground: { default: '#e3e6ee' },
    highlight: { default: '#8a93a6' },
    styles: {
      transparentOverlay: {
        background: { default: 'rgba(14, 16, 21, 0.82)' },
        foreground: { default: '#e3e6ee' },
      },
      dialog: { background: { default: '#1c2029' } },
      appHeader: { background: { default: '#121419' } },
      sidebar: {
        background: { ...background, default: '#151820' },
        foreground: { default: '#d7dbe5' },
        highlight: { default: '#8a93a6' },
      },
      sidebarHeader: {
        background: { default: '#17a88f' },
        foreground: { default: '#062a24' },
      },
      paneHeader: {
        foreground: { default: '#c9cfdb' },
        background: {
          default: '#141720',
          success: '#3fbf66',
          notice: '#e6b93f',
          warning: '#ec9a2c',
          danger: '#e45563',
          surprise: '#17b89c',
          info: '#5f88e6',
        },
      },
      pane: {
        background: { ...background, default: '#181b23' },
        foreground: { default: '#e3e6ee' },
        highlight: { default: '#8a93a6' },
      },
      editor: {
        background: { ...background, default: '#151820' },
      },
      link: { foreground: { default: '#1fd1b2' } },
    },
  },
};
