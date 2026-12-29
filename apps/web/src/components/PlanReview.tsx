import { useMutation } from '@tanstack/react-query';
import { Spinner } from './Spinner.tsx';
import { Link, useRouteContext } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import type { Brief, BriefPlace, PlanChoice, PlanProposal } from '../api.ts';
import { ticketsQueryKey } from '../board.ts';
import {
  briefQueryKey,
  briefsQueryKey,
  checkReason,
  confirmedPlanWords,
  madeTickets,
  maxReasonLength,
  planDecisionToSend,
  planLanes,
  planRefusalMessage,
  waitsForTitles,
  type SentPlanDecision,
} from '../briefs.ts';
import { visibleText } from '../review.ts';
import './Briefs.css';

/**
 * The planner's proposal, as written: every word is the agent's and is shown as text. Once it is
 * approved, each ticket has the key of the one made from it, which links there.
 */
export function PlanTickets({
  brief,
  proposal,
}: {
  readonly brief: Brief;
  readonly proposal: PlanProposal;
}) {
  const made = madeTickets(brief, proposal);
  return (
    <div className="plan-lanes">
      {planLanes(proposal).map(({ lane, tickets }) => (
        <section key={lane} className="plan-lane" aria-label={`${lane} lane`}>
          <h3 className="plan-lane-title">{lane}</h3>
          <ol className="plan-tickets">
            {tickets.map((ticket) => {
              const waitsFor = waitsForTitles(ticket, proposal);
              const own = made.get(ticket.key);
              return (
                <li key={ticket.key} className="plan-ticket">
                  <p className="plan-ticket-title">
                    {own === undefined ? null : (
                      <>
                        <Link
                          className="plan-ticket-key mono"
                          to="/projects/$projectId/tickets/$ticketId"
                          params={{ projectId: brief.project_id, ticketId: own.id }}
                        >
                          {own.key}
                        </Link>{' '}
                      </>
                    )}
                    {visibleText(ticket.title)}
                  </p>
                  {ticket.description === '' ? null : (
                    <p className="plan-ticket-description">{visibleText(ticket.description)}</p>
                  )}
                  {waitsFor.length === 0 ? null : (
                    <p className="plan-ticket-waits">
                      Waits for: {waitsFor.map(visibleText).join(', ')}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}

/**
 * Approve or reject exactly the proposal shown. A click turns the buttons pending at once; they
 * say "Approved" or "Rejected" only once the server has recorded the decision. If the planner
 * proposed again meanwhile, the server refuses, the page reads the new plan, and nothing is
 * decided until the person decides again.
 */
export function PlanDecision({
  place,
  brief,
  proposal,
}: {
  readonly place: BriefPlace;
  readonly brief: Brief;
  /** The proposal on the page, the only one these buttons decide on. */
  readonly proposal: PlanProposal;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const ids = useId();
  const sent = useRef<SentPlanDecision | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const confirmed = answered ?? confirmedPlanWords(brief);

  const decide = useMutation({
    mutationFn: (choice: PlanChoice) => {
      sent.current = planDecisionToSend(sent.current, choice, () => globalThis.crypto.randomUUID());
      return api.decidePlan(place, sent.current.choice, sent.current.key);
    },
    onSuccess: async (answer) => {
      if (answer.kind === 'ok') {
        setAnswered(confirmedPlanWords(answer.value));
      } else {
        // Refused: another choice, or this one on a new plan, is a new attempt with a new key.
        sent.current = undefined;
        setProblem(planRefusalMessage(answer));
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: briefQueryKey(place) }),
        queryClient.invalidateQueries({
          queryKey: briefsQueryKey(place.organizationId, place.projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: ticketsQueryKey(place.organizationId, place.projectId),
        }),
      ]);
    },
    onError: () => {
      // Nothing is known to be recorded; trying again sends the same key.
      setProblem('The decision couldn’t be sent. Check your connection and try again.');
    },
  });

  const send = (choice: PlanChoice) => {
    setProblem(undefined);
    decide.mutate(choice);
  };
  const pending = decide.isPending ? decide.variables : undefined;
  const canDecide = confirmed === undefined && brief.status === 'proposed';

  return (
    <div className="review-decision" aria-busy={decide.isPending}>
      {canDecide ? (
        <>
          <div className="review-buttons">
            <button
              type="button"
              className="review-button review-button-primary"
              disabled={decide.isPending}
              onClick={() => {
                send({ kind: 'approve', proposalId: proposal.id });
              }}
            >
              {pending?.kind === 'approve' ? (
                <>
                  <Spinner />
                  Approving…
                </>
              ) : (
                'Approve plan'
              )}
            </button>
            <button
              type="button"
              className="review-button"
              disabled={decide.isPending}
              aria-expanded={asking}
              aria-controls={`${ids}-reject`}
              onClick={() => {
                setAsking((open) => !open);
              }}
            >
              Reject plan
            </button>
          </div>
          {asking ? (
            <form
              id={`${ids}-reject`}
              className="review-changes"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                const error = checkReason(reason);
                setReasonError(error);
                if (error === undefined) {
                  send({ kind: 'reject', proposalId: proposal.id, reason: reason.trim() });
                } else {
                  document.getElementById(`${ids}-reason`)?.focus();
                }
              }}
            >
              <label htmlFor={`${ids}-reason`} className="review-label">
                Why are you rejecting it?
              </label>
              <textarea
                id={`${ids}-reason`}
                className="review-comment"
                rows={3}
                maxLength={maxReasonLength * 2}
                value={reason}
                aria-invalid={reasonError !== undefined}
                aria-describedby={reasonError === undefined ? undefined : `${ids}-reason-error`}
                onChange={(event) => {
                  setReason(event.target.value);
                }}
              />
              {reasonError === undefined ? null : (
                <p id={`${ids}-reason-error`} className="review-error">
                  {reasonError}
                </p>
              )}
              <button type="submit" className="review-button" disabled={decide.isPending}>
                {pending?.kind === 'reject' ? (
                  <>
                    <Spinner />
                    Rejecting…
                  </>
                ) : (
                  'Send rejection'
                )}
              </button>
            </form>
          ) : null}
        </>
      ) : null}
      {/* One live region, always present, so a screen reader hears each thing it says. */}
      <p className={confirmed === undefined ? 'review-status' : 'review-confirmed'} role="status">
        {confirmed === undefined ? (
          decide.isPending ? (
            'Sending your decision…'
          ) : (
            ''
          )
        ) : (
          <>
            <span className="review-confirmed-mark" aria-hidden="true">
              ✓
            </span>
            {confirmed}
          </>
        )}
      </p>
      {confirmed === 'Approved' ? (
        <p>
          <Link
            className="run-link"
            to="/projects/$projectId"
            params={{ projectId: place.projectId }}
          >
            See the tickets on the board
          </Link>
        </p>
      ) : null}
      {problem === undefined ? null : (
        <p className="review-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
