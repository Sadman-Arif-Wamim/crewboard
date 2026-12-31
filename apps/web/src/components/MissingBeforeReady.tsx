import './TicketForms.css';

/** What a draft still lacks for the agents. Advice: it can be marked Ready without. */
export function MissingBeforeReady({ missing }: { readonly missing: readonly string[] }) {
  return (
    <div className="ticket-missing">
      <h3>Before you mark it Ready</h3>
      {missing.length === 0 ? (
        <p>Nothing is missing.</p>
      ) : (
        <>
          <p>The agents work from this ticket alone. It still lacks:</p>
          <ul>
            {missing.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
