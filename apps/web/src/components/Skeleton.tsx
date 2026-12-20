import './Skeleton.css';

/**
 * Grey shapes where content is loading. The shapes are decoration; screen readers get the label.
 */
export function Skeleton({
  label,
  shape = 'lines',
}: {
  readonly label: string;
  readonly shape?: 'lines' | 'board';
}) {
  return (
    <div className={`skeleton skeleton-${shape}`}>
      <span className="visually-hidden">{label}</span>
      {shape === 'board' ? (
        [3, 2, 1, 2].map((cards, column) => (
          <div key={column} className="skeleton-column" aria-hidden="true">
            {Array.from({ length: cards }, (_, card) => (
              <span key={card} className="skeleton-card" />
            ))}
          </div>
        ))
      ) : (
        <>
          <span className="skeleton-bar" aria-hidden="true" />
          <span className="skeleton-bar" aria-hidden="true" />
          <span className="skeleton-bar" aria-hidden="true" />
        </>
      )}
    </div>
  );
}
