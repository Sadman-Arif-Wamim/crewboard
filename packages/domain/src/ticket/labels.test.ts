import { describe, expect, it } from 'vitest';
import {
  decideAddLabel,
  decideNewLabels,
  decideRemoveLabel,
  labelKey,
  maxLabelLength,
  maxLabelsPerProject,
  maxLabelsPerTicket,
  parseLabelName,
  sortedLabels,
  type LabelName,
} from './labels.ts';

function label(input: string): LabelName {
  const parsed = parseLabelName(input);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

const labels = (count: number, prefix = 'label') =>
  Array.from({ length: count }, (_, index) => label(`${prefix} ${String(index)}`));

describe('parseLabelName', () => {
  it('trims, and makes every run of spaces one', () => {
    expect(label('  good \u00A0 first   issue ')).toBe('good first issue');
  });

  it('accepts the longest label and names that hold signs of a URL', () => {
    expect(label('a'.repeat(maxLabelLength))).toHaveLength(maxLabelLength);
    expect(label('api/v2?&#%')).toBe('api/v2?&#%');
    expect(label('v1.2')).toBe('v1.2');
  });

  it.each([' ', '.', '..', 'a'.repeat(maxLabelLength + 1), 'one\ntwo', 'one\u202Etwo'])(
    'refuses %j',
    (input) => {
      expect(parseLabelName(input)).toMatchObject({ ok: false, error: { code: 'InvalidLabel' } });
    },
  );
});

describe('labelKey', () => {
  it.each([
    ['Bug', 'bug'],
    ['ÉTÉ', 'été'],
    ['\u2764\uFE0F', '\u2764'],
  ])('is the same for %j and %j', (one, other) => {
    expect(labelKey(label(one))).toBe(labelKey(label(other)));
  });
});

describe('sortedLabels', () => {
  it('goes by key, so the case makes no difference', () => {
    expect(sortedLabels([label('web'), label('API'), label('Bug')])).toEqual(['API', 'Bug', 'web']);
  });
});

describe('decideAddLabel', () => {
  it('makes a new label with the spelling given', () => {
    expect(decideAddLabel({ ticket: [], project: [] }, label('Bug'))).toEqual({
      ok: true,
      value: 'Bug',
    });
  });

  it('keeps the spelling the project uses already', () => {
    expect(decideAddLabel({ ticket: [], project: [label('Bug')] }, label('bug'))).toEqual({
      ok: true,
      value: 'Bug',
    });
  });

  it('changes nothing when the ticket has it, full or not', () => {
    const full = labels(maxLabelsPerTicket);
    expect(decideAddLabel({ ticket: full, project: full }, label('LABEL 0'))).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it('refuses one too many on the ticket', () => {
    const full = labels(maxLabelsPerTicket);
    expect(decideAddLabel({ ticket: full, project: full }, label('Bug'))).toMatchObject({
      ok: false,
      error: { code: 'LabelLimitReached', message: 'A ticket has at most 10 labels.' },
    });
  });

  it('refuses one too many in the project, but not one it has', () => {
    const full = labels(maxLabelsPerProject);
    expect(decideAddLabel({ ticket: [], project: full }, label('Bug'))).toMatchObject({
      ok: false,
      error: { code: 'LabelLimitReached' },
    });
    expect(decideAddLabel({ ticket: [], project: full }, label('label 7'))).toMatchObject({
      ok: true,
    });
  });
});

describe('decideNewLabels', () => {
  it('names each once, in order, spelled as the project does', () => {
    expect(
      decideNewLabels([label('API')], [label('web'), label('api'), label('Web'), label('bug')]),
    ).toEqual({ ok: true, value: ['API', 'bug', 'web'] });
  });

  it('counts new labels against the project’s limit', () => {
    const nearlyFull = labels(maxLabelsPerProject - 1);
    expect(decideNewLabels(nearlyFull, [label('one')])).toMatchObject({ ok: true });
    expect(decideNewLabels(nearlyFull, [label('one'), label('two')])).toMatchObject({
      ok: false,
      error: { code: 'LabelLimitReached' },
    });
  });
});

describe('decideRemoveLabel', () => {
  it('finds the ticket’s label whatever its case, or nothing', () => {
    expect(decideRemoveLabel([label('Bug')], label('BUG'))).toBe('Bug');
    expect(decideRemoveLabel([label('Bug')], label('web'))).toBeUndefined();
  });
});
