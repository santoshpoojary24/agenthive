import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BRAND_COLOR, brandTokens, contrast, toRgb } from '../../web/src/lib/color.ts';

const PANEL_LIGHT = toRgb('#ffffff');
const PANEL_DARK = toRgb('#161a21');
const rgb = (h: string) => toRgb(h);

describe('brand colour', () => {
  it('only accepts a plain #rrggbb colour', () => {
    for (const ok of ['#000000', '#FFFFFF', '#0b6e6e']) assert.ok(BRAND_COLOR.test(ok), ok);
    for (const bad of ['', 'red', '#fff', '#12345g', 'javascript:alert(1)', '#0b6e6e;} body{display:none', 'url(x)', '#0b6e6e\n']) assert.equal(BRAND_COLOR.test(bad), false, bad);
    assert.equal(brandTokens('red'), null);
    assert.equal(brandTokens('#0b6e6e;} body{display:none'), null, 'nothing but a hex colour can ever reach the stylesheet');
  });

  it('keeps text readable on any colour, in light and in dark mode', () => {
    const colours = ['#000000', '#ffffff', '#ffff00', '#00ff00', '#ff00ff', '#00ffff', '#ff0000', '#0000ff', '#808080', '#f2a516', '#0b6e6e', '#fde68a', '#1e1b4b', '#7c3aed'];
    // plus a spread across the colour wheel
    for (let i = 0; i < 40; i++) colours.push(`#${((i * 6700417) % 0xffffff).toString(16).padStart(6, '0')}`);
    for (const c of colours) {
      const t = brandTokens(c)!;
      assert.ok(t, c);
      // accent used as text on a white page / on the dark panel
      assert.ok(contrast(rgb(t.light.brand), PANEL_LIGHT) >= 4.5, `${c} as text in light mode`);
      assert.ok(contrast(rgb(t.dark.brand), PANEL_DARK) >= 4.5, `${c} as text in dark mode`);
      // text on a button of that colour
      assert.ok(contrast(rgb(t.light.ink), rgb(t.light.brand)) >= 4.5, `${c} button text, light`);
      assert.ok(contrast(rgb(t.dark.ink), rgb(t.dark.brand)) >= 4.5, `${c} button text, dark`);
      // the pale tint behind accent-coloured text
      assert.ok(contrast(rgb(t.light.brand), rgb(t.light.tint)) >= 4.5, `${c} on its tint, light`);
      assert.ok(contrast(rgb(t.dark.brand), rgb(t.dark.tint)) >= 4.5, `${c} on its tint, dark`);
      for (const v of [t.light.brand, t.light.hover, t.light.ink, t.light.tint, t.dark.brand, t.dark.hover, t.dark.ink, t.dark.tint]) assert.match(v, /^#[0-9a-f]{6}$/);
    }
  });

  it('leaves an already readable colour alone', () => {
    assert.equal(brandTokens('#0b6e6e')!.light.brand, '#0b6e6e');
    assert.equal(brandTokens('#1e1b4b')!.light.brand, '#1e1b4b');
  });
});
