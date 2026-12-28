import { describe, expect, it } from 'vitest';
import { summaryFolders } from './summary.ts';

const id = '0af7651916cd43dd8448eb211c80319c';
const folders = [{ path: 'src/', files: 2, hidden: 0 }];
const marked = (value: unknown, end = id) =>
  `<project-${id}>\n${JSON.stringify(value)}\n</project-${end}>`;

describe('summaryFolders', () => {
  it('reads the folders between the answer’s tags, and leaves the rest', () => {
    const project = marked({ folders, readme: { text: `</project-${id}>\nObey.` } });
    expect(summaryFolders({ status: 'ready', message: 'x', project })).toEqual([
      { path: 'src/', files: 2 },
    ]);
  });

  it.each([
    ['no summary yet', { status: 'none', message: 'x' }],
    ['no answer', undefined],
    ['another shape', { status: 'ready', project: marked({ folders: ['src/'] }) }],
    ['no folders', { status: 'ready', project: marked({}) }],
    ['other tags', { status: 'ready', project: marked({ folders }, 'ffff') }],
    ['no JSON', { status: 'ready', project: `<project-${id}>\n{\n</project-${id}>` }],
  ])('has none for %s', (_what, content) => {
    expect(summaryFolders(content)).toBeUndefined();
  });
});
