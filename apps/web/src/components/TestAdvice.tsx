import { useQuery } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { adviceWords, projectSummaryQuery } from '../test-advice.ts';
import './TestAdvice.css';

/**
 * Above a project's board: says when crewboard's pipeline does not run the project's tests. Nothing
 * while that is being read, or when it cannot be: the board works without it.
 */
export function TestAdvice({
  organizationId,
  projectId,
}: {
  readonly organizationId: string;
  readonly projectId: string;
}) {
  const { api } = useRouteContext({ from: '__root__' });
  const summary = useQuery(projectSummaryQuery(api, organizationId, projectId));
  const words = summary.data === undefined ? undefined : adviceWords(summary.data);
  if (words === undefined) {
    return null;
  }
  return (
    <section className="test-advice" aria-labelledby="test-advice-title">
      <h2 id="test-advice-title">{words.title}</h2>
      <p>{words.text}</p>
      {words.file === undefined ? null : (
        <>
          <details>
            <summary>{words.file.path}</summary>
            <pre>{words.file.text}</pre>
          </details>
          <p>{words.file.note}</p>
        </>
      )}
    </section>
  );
}
