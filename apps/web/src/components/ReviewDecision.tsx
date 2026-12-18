import { useMutation } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import type { Review, ReviewChoice, ReviewPlace } from '../api.ts';
import { ticketsQueryKey } from '../board.ts';
import {
  checkComment,
  confirmedWords,
  decisionToSend,
  maxCommentLength,
  refusalMessage,
  type SentDecision,
} from '../review-decision.ts';
import { ticketReviewQueryKey } from '../review.ts';
import { ticketHistoryQuery } from '../ticket-detail.ts';

/**
 * Approve or ask for changes, on exactly the commit the diff named. A click turns the buttons
 * pending at once, in the same frame; they say "Approved" or "Changes requested" only once the
 * server has recorded the decision. The pipeline learns of it from the outbox, so the ticket moves
 * on shortly after.
 */
export function ReviewDecision({
  place,
  review,
}: {
  readonly place: ReviewPlace;
  /**
   * The review, and the commit the diff beside these buttons shows. Open, the buttons decide on
   * it; decided, they are replaced by what the server recorded.
   */
  readonly review: Review;
}) {
  const { api, queryClient } = useRouteContext({ from: '__root__' });
  const ids = useId();
  const sent = useRef<SentDecision | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const [comment, setComment] = useState('');
  const [commentError, setCommentError] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  // What the server recorded: its answer to this person's decision, or the review as read since.
  const confirmed = answered ?? confirmedWords(review);

  const decide = useMutation({
    mutationFn: (choice: ReviewChoice) => {
      sent.current = decisionToSend(sent.current, choice, () => globalThis.crypto.randomUUID());
      return api.decideReview(place, sent.current.choice, sent.current.key);
    },
    onSuccess: async (answer) => {
      if (answer.kind === 'ok') {
        setAnswered(confirmedWords(answer.value));
      } else {
        // The server refused this choice: another one is a new attempt with a new key.
        sent.current = undefined;
        setProblem(refusalMessage(answer));
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ticketReviewQueryKey(place.organizationId, place.projectId, place.ticketId),
        }),
        queryClient.invalidateQueries({
          queryKey: ticketHistoryQuery(api, place.organizationId, place.projectId, place.ticketId)
            .queryKey,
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

  const send = (choice: ReviewChoice) => {
    setProblem(undefined);
    decide.mutate(choice);
  };
  const pending = decide.isPending ? decide.variables : undefined;

  return (
    <div className="review-decision" aria-busy={decide.isPending}>
      {confirmed === undefined ? (
        <>
          <div className="review-buttons">
            <button
              type="button"
              className="review-button review-button-primary"
              disabled={decide.isPending}
              onClick={() => {
                send({ kind: 'approve', commit: review.commit });
              }}
            >
              {pending?.kind === 'approve' ? (
                <>
                  <span className="review-spinner" aria-hidden="true" />
                  Approving…
                </>
              ) : (
                'Approve'
              )}
            </button>
            <button
              type="button"
              className="review-button"
              disabled={decide.isPending}
              aria-expanded={asking}
              aria-controls={`${ids}-changes`}
              onClick={() => {
                setAsking((open) => !open);
              }}
            >
              Request changes
            </button>
          </div>
          {asking ? (
            <form
              id={`${ids}-changes`}
              className="review-changes"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                const error = checkComment(comment);
                setCommentError(error);
                if (error === undefined) {
                  send({ kind: 'request-changes', commit: review.commit, comment });
                } else {
                  document.getElementById(`${ids}-comment`)?.focus();
                }
              }}
            >
              <label htmlFor={`${ids}-comment`} className="review-label">
                What should change?
              </label>
              <textarea
                id={`${ids}-comment`}
                className="review-comment"
                rows={4}
                maxLength={maxCommentLength * 2}
                value={comment}
                aria-invalid={commentError !== undefined}
                aria-describedby={commentError === undefined ? undefined : `${ids}-comment-error`}
                onChange={(event) => {
                  setComment(event.target.value);
                }}
              />
              {commentError === undefined ? null : (
                <p id={`${ids}-comment-error`} className="review-error">
                  {commentError}
                </p>
              )}
              <button type="submit" className="review-button" disabled={decide.isPending}>
                {pending?.kind === 'request-changes' ? (
                  <>
                    <span className="review-spinner" aria-hidden="true" />
                    Sending…
                  </>
                ) : (
                  'Send request'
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
      {problem === undefined ? null : (
        <p className="review-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
