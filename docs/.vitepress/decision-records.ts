/** What the decision record index shows for one record in `docs/adr`. */
export interface DecisionRecordSummary {
  readonly number: number;
  readonly title: string;
  readonly status: string;
  readonly date: string;
}

const headingPattern = /^# (\d+)\. (.+)$/m;
const statusPattern = /^- Status: (.+)$/m;
const datePattern = /^- Date: (\d{4}-\d{2}-\d{2})$/m;
const markdownLinkPattern = /\[([^\]]+)\]\([^)]*\)/g;

/**
 * Reads the heading, status and date that every record starts with (ADR 0001). A record without
 * them throws, so the docs build fails instead of publishing an incomplete index.
 */
export function parseDecisionRecord(markdown: string): DecisionRecordSummary {
  const heading = headingPattern.exec(markdown);
  const status = statusPattern.exec(markdown);
  const date = datePattern.exec(markdown);
  if (heading?.[1] === undefined || heading[2] === undefined) {
    throw new Error('A decision record must start with a heading such as "# 1. Title".');
  }
  if (status?.[1] === undefined) {
    throw new Error(`Decision record ${heading[1]} has no "- Status:" line.`);
  }
  if (date?.[1] === undefined) {
    throw new Error(`Decision record ${heading[1]} has no "- Date: YYYY-MM-DD" line.`);
  }
  return {
    number: Number(heading[1]),
    title: heading[2].trim(),
    // A status such as "Superseded by [ADR 0021](...)" keeps only the link text: the index
    // renders it as plain text.
    status: status[1].replace(markdownLinkPattern, '$1').trim(),
    date: date[1],
  };
}
