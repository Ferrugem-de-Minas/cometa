import React from 'react';

/** Cometa logo (kept under the upstream component name to avoid touching every import). */
export const InsomniaLogo = ({
  loading,
  ...props
}: {
  loading?: boolean;
} & React.SVGProps<SVGSVGElement>) => (
  <svg viewBox="0 0 1024 1024" width="28px" xmlns="http://www.w3.org/2000/svg" style={{ zIndex: 1 }} {...props}>
    <defs>
      <linearGradient id="cometa-bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#0f2a33" />
        <stop offset="1" stopColor="#121419" />
      </linearGradient>
      <linearGradient id="cometa-tail" x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="#1fd1b2" stopOpacity="0" />
        <stop offset="1" stopColor="#1fd1b2" />
      </linearGradient>
      <radialGradient id="cometa-head" cx="0.4" cy="0.4" r="0.6">
        <stop offset="0" stopColor="#fff6d6" />
        <stop offset="0.5" stopColor="#ffc24a" />
        <stop offset="1" stopColor="#f08a24" />
      </radialGradient>
    </defs>
    <rect x="32" y="32" width="960" height="960" rx="220" fill="url(#cometa-bg)" />
    <path d="M200 820 L640 380 L700 440 Z" fill="url(#cometa-tail)" opacity="0.55" />
    <path d="M250 860 L620 450 L660 500 Z" fill="url(#cometa-tail)" opacity="0.35" />
    <path d="M160 740 L590 340 L630 390 Z" fill="url(#cometa-tail)" opacity="0.35" />
    <circle cx="690" cy="330" r="150" fill="url(#cometa-head)">
      {loading && <animate attributeName="opacity" values="0.4;1;0.4" dur="2s" repeatCount="indefinite" />}
    </circle>
    <path d="M640 280 l-40 50 l40 50 M740 280 l40 50 l-40 50" fill="none" stroke="#3a2205" strokeWidth="26" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
