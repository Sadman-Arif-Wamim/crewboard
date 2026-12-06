import { createContentLoader, type LoaderModule } from 'vitepress';
import { parseDecisionRecord, type DecisionRecordSummary } from './decision-records.ts';

/** One row of the decision record index, with the page it links to. */
export interface DecisionRecordEntry extends DecisionRecordSummary {
  readonly url: string;
}

declare const data: readonly DecisionRecordEntry[];
export { data };

// Built from the records themselves, so the index can never miss one. The glob is relative to
// docs/ and leaves out the index page.
const records = createContentLoader('adr/[0-9][0-9][0-9][0-9]-*.md', {
  includeSrc: true,
  transform(pages): readonly DecisionRecordEntry[] {
    return pages
      .map((page) => ({ ...parseDecisionRecord(page.src ?? ''), url: page.url }))
      .sort((left, right) => left.number - right.number);
  },
});

// Re-exported without the content loader's own options, whose type VitePress does not export and
// whose optional field does not satisfy exactOptionalPropertyTypes.
export default {
  watch: records.watch,
  load: (watchedFiles) => records.load(watchedFiles),
} satisfies LoaderModule<readonly DecisionRecordEntry[]>;
