import { describe, expect, it } from 'vitest';
import {
  checkTicket,
  emptyTicketForm,
  fieldsOf,
  formOf,
  maxCriteria,
  maxCriterionLength,
  maxDescriptionLength,
  maxTitleLength,
  missingBeforeReady,
  refusalOfReady,
  refusalOfTicket,
  writeToSend,
} from './ticket-form.ts';

const fields = {
  ...{ title: 'Greet people', description: 'Say hello.', lane: 'docs' as const },
  ...{ acceptanceCriteria: ['It greets'], blockerIds: ['b'] },
};

describe('fieldsOf and formOf', () => {
  it('make one criterion of each line, leaving out the blank ones', () => {
    const form = { ...emptyTicketForm, title: ' Greet ', criteria: ' One \r\n\n  Two\n' };
    expect(fieldsOf(form)).toMatchObject({ title: 'Greet', acceptanceCriteria: ['One', 'Two'] });
  });

  it('give back the ticket the form was filled from', () => {
    const ticket = {
      ...{ status: 'draft' as const, id: 't', key: 'DEMO-1', project_id: 'p', created_at: '' },
      ...{ title: fields.title, description: ' As typed\n', lane: fields.lane },
      ...{ acceptance_criteria: ['One', 'Two'], labels: [], revision: 3, blocker_ids: ['b'] },
    };
    expect(fieldsOf(formOf(ticket))).toEqual({
      ...{ title: fields.title, description: ' As typed\n', lane: 'docs' },
      ...{ acceptanceCriteria: ['One', 'Two'], blockerIds: ['b'] },
    });
  });
});

describe('checkTicket', () => {
  it('accepts a ticket at its limits, counting an emoji once', () => {
    const atLimits = {
      ...fields,
      title: '🐛'.repeat(maxTitleLength),
      description: '🐛'.repeat(maxDescriptionLength),
      acceptanceCriteria: Array.from({ length: maxCriteria }, () =>
        '🐛'.repeat(maxCriterionLength),
      ),
    };
    expect(checkTicket(atLimits)).toEqual({});
  });

  it('says which field is wrong, and which criterion', () => {
    expect(checkTicket({ ...fields, title: '' })).toEqual({ title: 'Give the ticket a title.' });
    const long = { ...fields, acceptanceCriteria: ['Short', 'x'.repeat(maxCriterionLength + 1)] };
    expect(checkTicket(long).criteria).toContain('Number 2 is longer.');
    const many = Array.from({ length: maxCriteria + 1 }, () => 'One');
    expect(checkTicket({ ...fields, acceptanceCriteria: many }).criteria).toContain(
      'There are 11.',
    );
    const wordy = 'x'.repeat(maxDescriptionLength + 1);
    expect(Object.keys(checkTicket({ ...fields, description: wordy }))).toEqual(['description']);
    expect(Object.keys(checkTicket({ ...fields, title: 'x'.repeat(maxTitleLength + 1) }))).toEqual([
      'title',
    ]);
  });
});

describe('missingBeforeReady', () => {
  it('names what the agents would lack, and nothing for a whole ticket', () => {
    expect(missingBeforeReady(fields)).toEqual([]);
    expect(missingBeforeReady(fieldsOf(emptyTicketForm))).toHaveLength(3);
    expect(missingBeforeReady({ ...fields, acceptanceCriteria: [] })).toEqual([
      'Acceptance criteria: QA checks the work against each one.',
    ]);
  });
});

const refused = (code?: string, detail?: string) => ({
  ...{ kind: 'refused' as const, status: 409 },
  ...(code === undefined ? {} : { code }),
  ...(detail === undefined ? {} : { detail }),
});

describe('refusalOfTicket', () => {
  it.each([
    ['InvalidName', 'title'],
    ['InvalidTicketDescription', 'description'],
    ['InvalidAcceptanceCriteria', 'criteria'],
    ['CycleDetected', 'blockers'],
    ['SelfDependency', 'blockers'],
  ])('shows %s beside its field', (code, field) => {
    expect(refusalOfTicket(refused(code))).toMatchObject({ kind: 'field', field });
  });

  it('tells a person somebody was faster, and that their text is still there', () => {
    const refusal = refusalOfTicket(refused('TicketChanged'));
    expect(refusal.kind).toBe('changed');
    expect(refusal.message).toContain('your text is still here');
    expect(refusalOfTicket(refused('TicketNotDraft'))).toMatchObject({
      kind: 'form',
      message: expect.stringContaining('no longer a draft') as unknown,
    });
  });

  it('shows the server’s own words where it sends them, and a way on where it does not', () => {
    expect(refusalOfTicket(refused('InvalidName', 'Too long.')).message).toBe('Too long.');
    expect(refusalOfTicket(refused()).message).toBe('The ticket wasn’t saved. Try again.');
  });
});

describe('refusalOfReady', () => {
  it.each([
    ['TicketChanged', 'read it again'],
    ['RepositoryNotReady', 'repository is not ready'],
    ['TicketNotDraft', 'no longer a draft'],
    ['InvalidTransition', 'no longer a draft'],
    [undefined, 'Try again'],
  ])('explains %s', (code, words) => {
    expect(refusalOfReady(refused(code))).toContain(words);
  });
});

describe('writeToSend', () => {
  it('keeps the key of the same write, and makes a new one for another', () => {
    let keys = 0;
    const newKey = () => `key-${String((keys += 1))}`;
    const first = writeToSend(undefined, ['t', 1, fields], newKey);
    expect(writeToSend(first, ['t', 1, fields], newKey)).toBe(first);
    // The same text against a newer version is another edit.
    expect(writeToSend(first, ['t', 2, fields], newKey).key).toBe('key-2');
  });
});
