import { EmptyState } from '../components/EmptyState.tsx';
import { AgentIcon } from '../components/icons.tsx';
import { TopBar } from '../components/TopBar.tsx';

export function AgentsPage() {
  return (
    <>
      <title>crewboard · Agents and runs</title>
      <TopBar page="Agents and runs" />
      <h1 className="visually-hidden">Agents and runs</h1>
      <EmptyState icon={<AgentIcon />} title="No agents connected yet">
        Agents connect through a runner on your own machine. Their runs appear here as they work.
      </EmptyState>
    </>
  );
}
