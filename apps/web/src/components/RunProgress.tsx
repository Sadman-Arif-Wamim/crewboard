import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef } from 'react';
import type { ProgressRecord } from '../api.ts';
import type { ProgressState } from '../progress-stream.ts';
import { visibleText } from '../review.ts';
import { progressRows, refusalWords, toolStatusWords, type ProgressRow } from '../run-view.ts';
import './Runs.css';

/** How close to the end, in pixels, still counts as reading the newest entries. */
const followSlackPx = 48;

const stateWords: Record<ProgressState, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  ended: 'Ended',
};

/**
 * A job's session as its agent reported it, as a windowed log: only the rows in view are drawn,
 * so a session of thousands of entries stays light. Every word is the agent's and is shown as
 * text. While someone reads the end, new entries keep it in view; scrolling up stops that.
 */
export function RunProgress({
  records,
  state,
  label,
  prunedNotice,
}: {
  readonly records: readonly ProgressRecord[];
  readonly state: ProgressState;
  readonly label: string;
  /** Set when retention deleted this job's entries: said instead of an empty session. */
  readonly prunedNotice?: string | undefined;
}) {
  const rows = useMemo(() => progressRows(records), [records]);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  // The board does not use the React Compiler, so nothing memoizes what the virtualizer returns.
  // eslint-disable-next-line react-hooks/incompatible-library -- see above.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 32,
    overscan: 8,
    getItemKey: (index) => rows[index]?.key ?? String(index),
  });

  useEffect(() => {
    if (following.current && rows.length > 0) {
      virtualizer.scrollToIndex(rows.length - 1, { align: 'end' });
    }
  }, [rows.length, virtualizer]);

  return (
    <div className="run-progress">
      <p className="run-progress-state" role="status">
        <span className={`run-dot run-dot-${state}`} aria-hidden="true" />
        {stateWords[state]}
        {state === 'ended' ? ' · the job has finished' : null}
      </p>
      {rows.length === 0 ? (
        <p className="run-none">
          {prunedNotice ??
            (state === 'ended' ? 'The agent reported nothing.' : 'Nothing reported yet.')}
        </p>
      ) : null}
      {/* Focusable, so it scrolls from the keyboard; a log, so new lines are additions. */}
      <div
        ref={scroller}
        className="run-log"
        role="log"
        aria-label={label}
        aria-relevant="additions"
        tabIndex={0}
        hidden={rows.length === 0}
        onScroll={(event) => {
          const element = event.currentTarget;
          following.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < followSlackPx;
        }}
      >
        <div
          className="run-log-space"
          style={{ height: `${String(virtualizer.getTotalSize())}px` }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            return row === undefined ? null : (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                className={`run-row run-row-${row.kind}`}
                style={{ transform: `translateY(${String(item.start)}px)` }}
              >
                <RowContent row={row} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function RowContent({ row }: { readonly row: ProgressRow }) {
  switch (row.kind) {
    case 'message':
      return <p className="run-text">{visibleText(row.text)}</p>;
    case 'thought':
      return (
        <p className="run-text run-thought">
          <span className="visually-hidden">Thought: </span>
          {visibleText(row.text)}
        </p>
      );
    case 'tool_call':
      return (
        <p className="run-text run-tool">
          <span className={`run-tool-status run-tool-${row.status}`}>
            {toolStatusWords[row.status]}
          </span>
          <span className="run-tool-kind mono">{row.tool}</span>
          <span>{row.title === '' ? 'Untitled tool call' : visibleText(row.title)}</span>
        </p>
      );
    case 'permission':
      return (
        <p className="run-text run-tool">
          <span
            className={`run-tool-status run-tool-${row.decision === 'allowed' ? 'completed' : 'failed'}`}
          >
            {row.decision === 'allowed' ? 'Allowed' : 'Refused'}
          </span>
          <span className="run-tool-kind mono">{row.tool}</span>
          <span>
            {row.title === '' ? 'Untitled request' : visibleText(row.title)}
            {row.reason === null ? '' : ` (${refusalWords[row.reason]})`}
          </span>
        </p>
      );
    case 'plan':
      return (
        <div className="run-plan">
          <p className="run-plan-title">Plan</p>
          <ol className="run-plan-entries">
            {row.entries.map((entry, index) => (
              // The agent's plan is replaced whole; its position is its identity.
              <li key={index} className={`run-plan-entry run-plan-${entry.status}`}>
                {visibleText(entry.content)}
              </li>
            ))}
          </ol>
        </div>
      );
  }
}
