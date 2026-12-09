import { Database, Sprout, Network, Puzzle, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";

const ICONS: Record<string, typeof Database> = {
  "tailordb-erd": Database,
  architecture: Network,
  seed: Sprout,
  "function-run": SquareTerminal,
};

export function tabIcon(id: string, title: string): ReactNode {
  const Icon = ICONS[id] ?? Puzzle;
  return <Icon size={18} role="img" aria-label={title} />;
}
