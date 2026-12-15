import { useNavigate } from '@tanstack/react-router';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { CreateProjectDialog } from './CreateProjectDialog.tsx';

const OpenCreateProject = createContext<(() => void) | undefined>(undefined);

/**
 * Holds the one create-project dialog of the workspace, so every "Create project" button opens
 * the same dialog. A created project opens at once.
 */
export function CreateProjectProvider({
  organizationId,
  children,
}: {
  readonly organizationId: string;
  readonly children: ReactNode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const navigate = useNavigate();
  return (
    <OpenCreateProject
      value={() => {
        setIsOpen(true);
      }}
    >
      {children}
      <CreateProjectDialog
        organizationId={organizationId}
        isOpen={isOpen}
        onClose={() => {
          setIsOpen(false);
        }}
        onCreated={(project) => {
          setIsOpen(false);
          void navigate({ to: '/projects/$projectId', params: { projectId: project.id } });
        }}
      />
    </OpenCreateProject>
  );
}

/** Opens the create-project dialog. Only inside a `CreateProjectProvider`. */
export function useOpenCreateProject(): () => void {
  const open = useContext(OpenCreateProject);
  if (open === undefined) {
    throw new Error('useOpenCreateProject is used outside a CreateProjectProvider.');
  }
  return open;
}
