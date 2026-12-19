import React from 'react';

import logo from '../images/insomnia-logo.svg';

/** Logo do Cometa, o mesmo desenho do ícone (o nome do componente vem do Insomnia, para não mexer em todos os imports). */
export const InsomniaLogo = ({ loading, className, style, ...props }: { loading?: boolean } & Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'loading'>) => (
  <img src={logo} alt="" width={28} draggable={false} {...props} className={`${className || ''} ${loading ? 'animate-pulse' : ''}`} style={{ zIndex: 1, ...style }} />
);
