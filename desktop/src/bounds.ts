import type { Bounds } from './config';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export const MIN_WIDTH = 900;
export const MIN_HEIGHT = 600;
export const DEFAULT_SIZE = { width: 1280, height: 820 };

/** The window position to restore. It is dropped when it would be mostly off every screen (a monitor that is no longer plugged in). */
export function sanitizeBounds(saved: Bounds | null, displays: Rect[]): Bounds | null {
  if (!saved || displays.length === 0) return null;
  const width = Math.max(MIN_WIDTH, saved.width);
  const height = Math.max(MIN_HEIGHT, saved.height);
  const visible = displays.some((d) => {
    const w = Math.min(saved.x + width, d.x + d.width) - Math.max(saved.x, d.x);
    const h = Math.min(saved.y + height, d.y + d.height) - Math.max(saved.y, d.y);
    return w >= 200 && h >= 100;
  });
  if (!visible) return null;
  const biggest = displays.reduce((a, d) => (d.width * d.height > a.width * a.height ? d : a));
  return { x: saved.x, y: saved.y, width: Math.min(width, Math.max(MIN_WIDTH, biggest.width)), height: Math.min(height, Math.max(MIN_HEIGHT, biggest.height)) };
}
