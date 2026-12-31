// Line icons from the approved design. All are decorative: the text or label next to each one
// carries the meaning, so they are hidden from assistive technology.
import type { ReactNode } from 'react';

interface IconProps {
  readonly size?: number;
  readonly strokeWidth?: number;
}

function Svg({
  size = 16,
  strokeWidth = 1.8,
  children,
}: IconProps & { readonly children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function SunIcon() {
  return (
    <Svg>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </Svg>
  );
}

export function MoonIcon() {
  return (
    <Svg>
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
    </Svg>
  );
}

export function KeyIcon({ size = 20 }: IconProps) {
  return (
    <Svg size={size} strokeWidth={size > 16 ? 1.8 : 2}>
      <circle cx="8" cy="15" r="4" />
      <path d="M11 12l9-9M17 6l3 3M15 8l2 2" />
    </Svg>
  );
}

export function BoardIcon() {
  return (
    <Svg>
      <rect x="3" y="4" width="5" height="16" rx="1" />
      <rect x="10" y="4" width="5" height="10" rx="1" />
      <rect x="17" y="4" width="4" height="13" rx="1" />
    </Svg>
  );
}

export function AgentIcon({ size = 16 }: IconProps) {
  return (
    <Svg size={size}>
      <rect x="4" y="8" width="16" height="11" rx="3" />
      <path d="M12 4v4M9 13h.01M15 13h.01" />
    </Svg>
  );
}

export function PeopleIcon() {
  return (
    <Svg>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.9a3.5 3.5 0 0 1 0 6.2M18 14.3a6.5 6.5 0 0 1 3.5 5.7" />
    </Svg>
  );
}

export function ChevronDownIcon() {
  return (
    <Svg size={14} strokeWidth={2}>
      <path d="M6 9l6 6 6-6" />
    </Svg>
  );
}

export function ChevronRightIcon() {
  return (
    <Svg strokeWidth={2}>
      <path d="M9 6l6 6-6 6" />
    </Svg>
  );
}

export function SignOutIcon() {
  return (
    <Svg size={15}>
      <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H4" />
    </Svg>
  );
}

export function PlusIcon({ size = 15 }: IconProps) {
  return (
    <Svg size={size} strokeWidth={2.2}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}
