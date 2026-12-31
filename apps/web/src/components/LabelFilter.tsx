import { useNavigate } from '@tanstack/react-router';
import { useRef } from 'react';
import { hiddenWords, toggledLabel } from '../board-filter.ts';
import { sameLabelAs } from '../ticket-labels.ts';

/**
 * The board's labels as switches, kept in the URL. What the filter hides is always said, and one button
 * shows everything again.
 */
export function LabelFilter({
  projectId,
  labels,
  chosen,
  hidden,
}: {
  readonly projectId: string;
  /** Every label the board's tickets have. */
  readonly labels: readonly string[];
  readonly chosen: readonly string[];
  readonly hidden: number;
}) {
  const navigate = useNavigate();
  const group = useRef<HTMLDivElement>(null);
  const isOn = (label: string) => chosen.some(sameLabelAs(label));
  // One from an old link stays in the list, so that it can be switched off.
  const shown = [...labels, ...chosen.filter((label) => !labels.some(sameLabelAs(label)))];
  const show = (label: string[] | undefined) => {
    // Its own entry in the history, so that Back undoes it.
    void navigate({ to: '/projects/$projectId', params: { projectId }, search: { label } });
  };
  return (
    <div className="board-filter">
      {shown.length === 0 ? null : (
        <div
          ref={group}
          tabIndex={-1}
          role="group"
          aria-label="Filter by label"
          className="board-filter-labels"
        >
          {shown.map((label) => (
            <button
              key={label}
              type="button"
              className="board-filter-label"
              aria-pressed={isOn(label)}
              onClick={() => {
                show(toggledLabel(chosen, label));
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {/* Always there, so that a screen reader notices when it changes. */}
      <p className="board-filter-hidden" role="status">
        {chosen.length === 0 ? '' : hiddenWords(hidden)}
      </p>
      {chosen.length === 0 ? null : (
        <button
          type="button"
          className="board-filter-clear"
          onClick={() => {
            show(undefined);
            // This button goes away with the filter.
            group.current?.focus();
          }}
        >
          Clear filter
        </button>
      )}
    </div>
  );
}
