import React, { useId } from "react";

interface BrandIconProps {
  size?: number;
  className?: string;
}

/**
 * HeadFacility Brand Emblem — Option A (Rose Matrix Bridge).
 * Inherits the Tailscale / Headscale / Headplane 3x3 dot-matrix grammar with
 * Headscale signature rose primary node and a center-row tunnel bridge pill.
 * Automatically adapts to light and dark modes via CSS tokens.
 */
export const BrandIcon: React.FC<BrandIconProps> = ({ size = 20, className = "" }) => {
  const uid = useId().replace(/:/g, "");
  const lightGradId = `hf-bg-l-${uid}`;
  const darkGradId = `hf-bg-d-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={lightGradId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#F4F6F9" />
        </linearGradient>
        <linearGradient id={darkGradId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1C202B" />
          <stop offset="100%" stopColor="#13161E" />
        </linearGradient>
      </defs>

      {/* Light squircle card */}
      <rect
        x="1.5"
        y="1.5"
        width="61"
        height="61"
        rx="15"
        fill={`url(#${lightGradId})`}
        stroke="#D7DDE6"
        strokeWidth="1.5"
        className="dark:hidden"
      />
      {/* Dark squircle card */}
      <rect
        x="1.5"
        y="1.5"
        width="61"
        height="61"
        rx="15"
        fill={`url(#${darkGradId})`}
        stroke="#2B3242"
        strokeWidth="1.5"
        className="hidden dark:block"
      />

      {/* Row 1: Headscale Rose Primary Node + 2 Ink Dots */}
      <circle cx="18.5" cy="18.5" r="5.2" className="fill-[#E26B96] dark:fill-[#F8B5CB]" />
      <circle cx="32" cy="18.5" r="4.6" className="fill-[#1E2024] dark:fill-[#F1EFEA]" />
      <circle cx="45.5" cy="18.5" r="4.6" className="fill-[#1E2024] dark:fill-[#F1EFEA]" />

      {/* Row 2: Left Spine + Tunnel Bridge Pill + Rose Endpoint */}
      <circle cx="18.5" cy="32" r="4.6" className="fill-[#1E2024] dark:fill-[#F1EFEA]" />
      <rect
        x="27.4"
        y="27.4"
        width="22.7"
        height="9.2"
        rx="4.6"
        className="fill-[#1E2024] dark:fill-[#F1EFEA]"
      />
      <circle cx="45.5" cy="32" r="2.25" className="fill-[#E26B96] dark:fill-[#F8B5CB]" />

      {/* Row 3: Left Spine + 2 Muted Mesh Lattice Dots */}
      <circle cx="18.5" cy="45.5" r="4.6" className="fill-[#1E2024] dark:fill-[#F1EFEA]" />
      <circle cx="32" cy="45.5" r="4.6" className="fill-[#D5D3D0] dark:fill-[#363C49]" />
      <circle cx="45.5" cy="45.5" r="4.6" className="fill-[#D5D3D0] dark:fill-[#363C49]" />
    </svg>
  );
};
