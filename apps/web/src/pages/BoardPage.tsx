import { EmptyState } from '../components/EmptyState.tsx';
import { BoardIcon } from '../components/icons.tsx';
import { TopBar } from '../components/TopBar.tsx';

export function BoardPage() {
  return (
    <>
      <title>crewboard · Board</title>
      <TopBar page="Board" />
      <h1 className="visually-hidden">Board</h1>
      <EmptyState icon={<BoardIcon />} title="No projects yet">
        Projects you create or join appear here, each with its board of tickets.
      </EmptyState>
    </>
  );
}
