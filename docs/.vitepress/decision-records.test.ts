import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDecisionRecord } from './decision-records.ts';

const recordFilePattern = /^(\d{4})-[a-z0-9-]+\.md$/;

describe('parseDecisionRecord', () => {
  it('reads the number, title, status and date', () => {
    const markdown = [
      '# 7. A modular monolith',
      '',
      '- Status: Accepted',
      '- Date: 2026-12-04',
      '',
      '## Context',
    ].join('\n');

    expect(parseDecisionRecord(markdown)).toEqual({
      number: 7,
      title: 'A modular monolith',
      status: 'Accepted',
      date: '2026-12-04',
    });
  });

  it('keeps only the text of a link in the status', () => {
    const markdown = [
      '# 3. Old choice',
      '- Status: Superseded by [ADR 0021](0021-new-choice.md)',
      '- Date: 2026-12-04',
    ].join('\n');

    expect(parseDecisionRecord(markdown).status).toBe('Superseded by ADR 0021');
  });

  it('rejects a record without a numbered heading', () => {
    expect(() => parseDecisionRecord('# Title\n- Status: Accepted\n- Date: 2026-12-04')).toThrow(
      /must start with a heading/,
    );
  });

  it('rejects a record without a status', () => {
    expect(() => parseDecisionRecord('# 2. Title\n- Date: 2026-12-04')).toThrow(/no "- Status:"/);
  });

  it('rejects a record without a date', () => {
    expect(() => parseDecisionRecord('# 2. Title\n- Status: Accepted')).toThrow(/no "- Date:/);
  });
});

describe('the records in docs/adr', () => {
  it('all parse, numbered in order from 1 with no gaps, matching their file names', async () => {
    const directory = join(import.meta.dirname, '..', 'adr');
    const fileNames = (await readdir(directory)).filter((name) => name !== 'index.md').sort();

    const numbers = await Promise.all(
      fileNames.map(async (fileName) => {
        const fileNumber = recordFilePattern.exec(fileName)?.[1];
        expect(fileNumber, `${fileName} is not named like 0001-short-title.md`).toBeDefined();
        const record = parseDecisionRecord(await readFile(join(directory, fileName), 'utf8'));
        expect(record.number, fileName).toBe(Number(fileNumber));
        return record.number;
      }),
    );

    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
  });
});
