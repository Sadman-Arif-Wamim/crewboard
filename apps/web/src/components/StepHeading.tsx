import { useEffect, useRef, type ReactNode } from 'react';

/**
 * The heading of a sign-in step. It takes focus when it appears, so keyboard and screen
 * reader users land in the new step, and Tab continues from it. It focuses once per mount;
 * give each step its own key so a step change always mounts a new heading.
 */
export function StepHeading({
  className,
  children,
}: {
  readonly className: string;
  readonly children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <h1 ref={heading} tabIndex={-1} className={className}>
      {children}
    </h1>
  );
}
