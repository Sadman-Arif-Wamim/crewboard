import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useRouteContext } from '@tanstack/react-router';
import type { ReviewedRun, ReviewPlace, Ticket } from '../api.ts';
import { reviewDiffQuery, reviewStateWords, ticketReviewQuery, visibleText } from '../review.ts';
import { DiffView } from './DiffView.tsx';
import { ReviewDecision } from './ReviewDecision.tsx';
import './ReviewSection.css';
import { Skeleton } from './Skeleton.tsx';
import { useNames } from './use-names.ts';

const workspace = getRouteApi('/_signed-in/_workspace');

const testWords = {
  passed: 'Tests passed',
  failed: 'Tests failed',
  timed_out: 'Tests timed out',
  not_configured: 'No tests configured',
} as const;

/** A run that made or checked the work: what its agent said, and how its tests went. */
function RunFacts({ label, run }: { readonly label: string; readonly run: ReviewedRun }) {
  return (
    <div className="review-run">
      <h4 className="panel-label">
        {label} · <span className="mono">{run.stage}</span>
      </h4>
      {run.summary === null ? (
        <p className="panel-none">The agent left no summary.</p>
      ) : (
        // An agent's words: untrusted, shown only as text.
        <p className="review-summary">{visibleText(run.summary)}</p>
      )}
      {run.test === null ? null : (
        <p className={`review-test review-test-${run.test.status}`}>{testWords[run.test.status]}</p>
      )}
    </div>
  );
}

function Diff({ place }: { readonly place: ReviewPlace }) {
  const { api } = useRouteContext({ from: '__root__' });
  const diff = useQuery(reviewDiffQuery(api, place));
  if (diff.isPending) {
    return <Skeleton label="Loading the change…" />;
  }
  if (diff.isError || diff.data.kind === 'refused') {
    const busy = diff.data?.kind === 'refused' && diff.data.status === 503;
    return (
      <div className="panel-none" role="alert">
        <p>
          {busy ? 'The server is busy computing other changes.' : 'The change couldn’t be loaded.'}
        </p>
        <button
          type="button"
          className="panel-button"
          onClick={() => {
            void diff.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  return <DiffView diff={diff.data.value} />;
}

/**
 * A ticket's latest review: the work's commit, what made and checked it, and, while it waits for
 * a person, the decision beside its diff.
 */
export function ReviewSection({ ticket }: { readonly ticket: Ticket }) {
  const { organization } = workspace.useRouteContext();
  const { api } = useRouteContext({ from: '__root__' });
  const snapshot = useQuery(ticketReviewQuery(api, organization.id, ticket.project_id, ticket.id));
  const decidedBy = snapshot.data?.review.decision?.decided_by;
  const nameOf = useNames(decidedBy === undefined ? [] : [decidedBy]);
  if (snapshot.isPending || snapshot.isError || snapshot.data === null) {
    // A ticket never reviewed has no section; a failed read leaves the rest of the panel usable.
    return null;
  }
  const { review, author, checks } = snapshot.data;
  const place: ReviewPlace = {
    organizationId: organization.id,
    projectId: ticket.project_id,
    ticketId: ticket.id,
    reviewId: review.id,
  };
  const waiting = review.status === 'open' && ticket.status === 'in_review';
  const comment = review.decision?.comment ?? null;
  return (
    <section className="panel-section review" aria-labelledby="panel-review">
      <h3 id="panel-review" className="panel-section-title">
        Review
      </h3>
      <p className={waiting ? 'review-state review-state-waiting' : 'review-state'}>
        {reviewStateWords(review, nameOf)}
      </p>
      {comment === null ? null : (
        <blockquote className="review-quote">{visibleText(comment)}</blockquote>
      )}
      {author === null ? null : <RunFacts label="Made by" run={author} />}
      {checks.map((check) => (
        <RunFacts key={check.job_id} label="Checked by" run={check} />
      ))}
      <div className="review-change">
        {/* Right beside the diff, and kept in view while it scrolls. */}
        {/* Still there once decided: refreshing the review must not take away the live region
            that says what the server recorded. */}
        {waiting || review.status === 'decided' ? (
          <ReviewDecision key={review.id} place={place} review={review} />
        ) : null}
        <Diff place={place} />
      </div>
    </section>
  );
}
