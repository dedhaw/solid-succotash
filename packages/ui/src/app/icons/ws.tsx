/**
 * The design's own icon set (design/prototype/js/icons.js): 24x24, drawn with
 * a 1.6 stroke. The shell uses these where the prototype does, so the frame
 * reads the same; everything else uses lucide-react.
 */
import type { ReactNode } from "react";

export interface WsIconProps {
  size?: number;
  strokeWidth?: number;
}

function Svg({ size = 14, strokeWidth = 1.6, children }: WsIconProps & { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: "none" }}
    >
      {children}
    </svg>
  );
}

export function BranchIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <circle cx="6" cy="5" r="2.5" />
      <circle cx="6" cy="19" r="2.5" />
      <circle cx="18" cy="7" r="2.5" />
      <path d="M6 7.5v9" />
      <path d="M18 9.5c0 4-6 3-12 7" />
    </Svg>
  );
}

export function FolderIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.5h8.8A1.5 1.5 0 0 1 21 9v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z" />
    </Svg>
  );
}

export function PlusIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function XIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Svg>
  );
}

/** The agent's mark in the new-tab menu. */
export function SparkIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
    </Svg>
  );
}

export function TermIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="m5 8 4 4-4 4" />
      <path d="M12 17h7" />
    </Svg>
  );
}

export function GlobeIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17" />
      <path d="M12 3.5c2.6 2.4 3.8 5.2 3.8 8.5s-1.2 6.1-3.8 8.500c-2.600-2.400-3.800-5.200-3.800-8.500s1.200-6.100 3.800-8.500z" />
    </Svg>
  );
}

export function CodeIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="m8 7-5 5 5 5" />
      <path d="m16 7 5 5-5 5" />
    </Svg>
  );
}

export function PlayIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="M7.500 4.800v14.400a.8.800 0 0 0 1.220.680l11.400-7.200a.8.800 0 0 0 0-1.360l-11.400-7.200a.8.800 0 0 0-1.220.680z" />
    </Svg>
  );
}

export function ShapesIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="3.5" width="8" height="8" rx="1.5" />
      <circle cx="16.5" cy="16.5" r="4.2" />
      <path d="M12 14.5 8 20.500H3.500l4-6z" />
    </Svg>
  );
}

export function UserIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="9" r="3.6" />
      <path d="M5 19.5c1.4-3 4-4.4 7-4.4s5.6 1.4 7 4.4" />
    </Svg>
  );
}

export function SidebarIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
      <path d="M9.5 4.5v15" />
    </Svg>
  );
}

export function UpDownIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="m8 9 4-4 4 4" />
      <path d="m8 15 4 4 4-4" />
    </Svg>
  );
}

export function CheckIcon(props: WsIconProps) {
  return (
    <Svg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.500" />
    </Svg>
  );
}
