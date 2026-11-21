import { useEffect } from 'react';
import { useWs } from './session';
import { BRAND_COLOR, brandTokens, type BrandTokens } from './color';

export { BRAND_COLOR, brandTokens };

const block = (t: BrandTokens) => `--brand:${t.brand};--brand-hover:${t.hover};--brand-ink:${t.ink};--brand-tint:${t.tint};`;

/** Applies (or clears) the accent colour for the whole page. Only a validated #rrggbb value is ever written. */
export function applyBrandColor(color: string | null | undefined) {
  const id = 'ah-brand';
  const old = document.getElementById(id);
  const t = color ? brandTokens(color) : null;
  if (!t) {
    old?.remove();
    return;
  }
  const el = old ?? Object.assign(document.createElement('style'), { id });
  el.textContent = `:root{${block(t.light)}}:root[data-theme='dark']{${block(t.dark)}}`;
  if (!old) document.head.appendChild(el);
}

/** The current workspace's own name and colour. Call once, high up, so the colour is applied everywhere. */
export function useBrandTheme() {
  const { ws } = useWs();
  const color = ws.brand?.color ?? '';
  useEffect(() => {
    applyBrandColor(color);
    return () => applyBrandColor(null);
  }, [color]);
  return { name: ws.brand?.name?.trim() || '', color };
}
