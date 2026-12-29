import { commitSubject, isTicketKey, runTrailer, ticketTrailer } from '@crewboard/domain';

/**
 * The message of the commit that holds a run's work (ADR 0057). Its first line names the ticket as
 * people do. The IDs come last, as trailers: git reads those from the last paragraph only, so
 * nothing in the ticket's title can add one.
 */
export function runCommitMessage(
  job: {
    readonly ticketId: string;
    readonly runId: string;
    readonly stage: string;
    readonly attempt: number;
  },
  ticket: {
    /** Missing from the answer of a server of the release before keys. */
    readonly key?: string | undefined;
    /** Untrusted text. */
    readonly title: string;
  },
): string {
  const { ticketId, runId, stage, attempt } = job;
  const subject =
    ticket.key !== undefined && isTicketKey(ticket.key)
      ? commitSubject(ticket.key, ticket.title)
      : `crewboard: ${stage} for ticket ${ticketId}`;
  return [
    subject,
    `Stage ${stage}, attempt ${String(attempt)}.`,
    `${ticketTrailer}: ${ticketId}\n${runTrailer}: ${runId}`,
  ].join('\n\n');
}
