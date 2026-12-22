import { findIconDefinition, type IconLookup, library } from '@fortawesome/fontawesome-svg-core';
import {
  FontAwesomeIcon,
  type FontAwesomeIconProps,
} from '@fortawesome/react-fontawesome';
import React, { useEffect, useState } from 'react';

import { iconSet } from './icon-set';

library.add(...iconSet);

let allIcons: Promise<void> | null = null;

/** Plugins can use any Font Awesome icon, so the full packages are loaded when one is missing. */
function loadAllIcons() {
  allIcons ??= Promise.all([
    import('@fortawesome/free-solid-svg-icons'),
    import('@fortawesome/free-regular-svg-icons'),
    import('@fortawesome/free-brands-svg-icons'),
  ]).then(([{ fas }, { far }, { fab }]) => library.add(fas, far, fab));
  return allIcons;
}

function isMissing(icon: FontAwesomeIconProps['icon']) {
  // 'empty' is how the interface asks for a blank space.
  if (!icon || icon as string === 'empty' || (typeof icon === 'object' && 'icon' in icon)) {
    return false;
  }
  const lookup = (typeof icon === 'string' ? { prefix: 'fas', iconName: icon } : Array.isArray(icon) ? { prefix: icon[0], iconName: icon[1] } : icon) as IconLookup;
  return !findIconDefinition(lookup);
}

export const Icon = (props: FontAwesomeIconProps) => {
  const [, setLoaded] = useState(false);
  const missing = isMissing(props.icon);
  useEffect(() => {
    if (!missing) {
      return;
    }
    let mounted = true;
    loadAllIcons().then(() => mounted && setLoaded(true));
    return () => {
      mounted = false;
    };
  }, [missing]);
  return <FontAwesomeIcon {...props} />;
};
