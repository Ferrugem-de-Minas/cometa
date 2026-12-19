import React from 'react';

import { InsomniaLogo } from './insomnia-icon';

/** Igual à tela de abertura do index.html, onde fica a animação, para uma emendar na outra. */
export const AppLoadingIndicator = () => (
  <div id="app-loading-indicator" className="w-full h-full flex items-center justify-center">
    <InsomniaLogo width={100} style={{ animation: 'cometa-pulse 1.6s ease-in-out infinite' }} />
  </div>
);
