/** Pure colour maths for the brand colour. No imports, so it can be tested on its own. */
export const BRAND_COLOR = /^#[0-9a-fA-F]{6}$/;

export type Rgb = [number, number, number];
export const toRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const toHex = (c: Rgb) => `#${c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')}`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
export const lum = (c: Rgb) => {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
};
export const contrast = (a: Rgb, b: Rgb) => {
  const [hi, lo] = lum(a) > lum(b) ? [lum(a), lum(b)] : [lum(b), lum(a)];
  return (hi + 0.05) / (lo + 0.05);
};

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const PANEL_DARK = toRgb('#161a21');
const INK_DARK = toRgb('#06201e');

export interface BrandTokens {
  brand: string;
  hover: string;
  ink: string;
  tint: string;
}

/**
 * Turns the colour a business picked into the app's accent colours for light and dark mode. The colour is nudged
 * (darker on light, lighter on dark) only as far as needed so that text on it stays readable, whatever was chosen.
 */
export function brandTokens(hex: string): { light: BrandTokens; dark: BrandTokens } | null {
  if (!BRAND_COLOR.test(hex)) return null;
  const base = toRgb(hex);

  // Accent-coloured text sits on the page and on its own pale tint, so both must stay readable.
  const lightTint = (c: Rgb) => mix(c, WHITE, 0.88);
  let l = base;
  for (let i = 0; i < 30 && (contrast(l, WHITE) < 4.6 || contrast(l, lightTint(l)) < 4.6); i++) l = mix(l, BLACK, 0.08);
  const light: BrandTokens = { brand: toHex(l), hover: toHex(mix(l, BLACK, 0.14)), ink: '#ffffff', tint: toHex(lightTint(l)) };

  const darkTint = (c: Rgb) => mix(c, PANEL_DARK, 0.8);
  let d = base;
  for (let i = 0; i < 30 && (contrast(d, PANEL_DARK) < 4.6 || contrast(d, darkTint(d)) < 4.6); i++) d = mix(d, WHITE, 0.1);
  const dark: BrandTokens = { brand: toHex(d), hover: toHex(mix(d, WHITE, 0.14)), ink: contrast(d, INK_DARK) >= contrast(d, WHITE) ? toHex(INK_DARK) : '#ffffff', tint: toHex(darkTint(d)) };
  return { light, dark };
}

