import React from 'react';

interface TriadMarkProps {
  className?: string;
  size?: number;
}

export const TriadMark: React.FC<TriadMarkProps> = ({ className = '', size = 24 }) => (
  <svg
    viewBox="0 0 128 128"
    width={size}
    height={size}
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <g transform="translate(64 75) scale(0.94) translate(-64 -64)">
      <path d="M 64 6.7 Q 44.8 32 64 57.3 Q 56.0 32 64 6.7 Z" />
      <path d="M 64 6.7 Q 44.8 32 64 57.3 Q 56.0 32 64 6.7 Z" transform="rotate(120 64 64)" />
      <path d="M 64 6.7 Q 44.8 32 64 57.3 Q 56.0 32 64 6.7 Z" transform="rotate(240 64 64)" />
    </g>
  </svg>
);
