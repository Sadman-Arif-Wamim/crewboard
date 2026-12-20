import { describe, expect, it } from 'vitest';

// Every look lives in styles/tokens.css, so that a theme can swap it (Direction A).
const sources: Readonly<Record<string, string>> = import.meta.glob(['./**/*.css', './**/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const tokens = sources['./styles/tokens.css'] ?? '';

const literalColour = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(|:\s*(?:white|black)\b/i;
const tokenized =
  /^\s*(?:font-size|font-family|border-radius|box-shadow|padding[a-z-]*|margin[a-z-]*|gap|row-gap|column-gap):([^;]+);/gm;

/** The declarations of a tokenized property that spell out a value of their own. */
function literals(css: string): readonly string[] {
  return [...css.matchAll(tokenized)]
    .filter(([, value = '']) => {
      const rest = value.replace(/var\(--[a-z0-9-]+\)/g, '').trim();
      // -1px pulls an element hidden from view out of the layout; it is not spacing.
      return !/^(?:(?:0|auto|none|inherit|-1px)\s*)*$/.test(rest);
    })
    .map(([declaration]) => declaration.trim());
}

function names(block: string): readonly string[] {
  return [...block.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map(([, name = '']) => name).toSorted();
}

describe('design tokens', () => {
  it('are the only place a colour, font, radius, spacing or shadow is spelled out', () => {
    const offending = Object.entries(sources)
      .filter(([file]) => file !== './styles/tokens.css')
      .flatMap(([file, text]) => [
        ...(literalColour.test(text) ? [`${file}: a colour`] : []),
        ...literals(text).map((declaration) => `${file}: ${declaration}`),
      ]);
    expect(Object.keys(sources).length).toBeGreaterThan(20);
    expect(Object.values(sources).filter((text) => text === '')).toEqual([]);
    expect(offending).toEqual([]);
  });

  it('give every colour and shadow a light and a dark value', () => {
    const [light = '', dark = ''] = tokens.split(':root.dark');
    const themed = names(light).filter((name) => !/^--(font|text|radius|space|motion)-/.test(name));
    expect(themed.length).toBeGreaterThan(15);
    expect(names(dark)).toEqual(themed);
  });
});
