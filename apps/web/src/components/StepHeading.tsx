import { useEffect, useRef, type ReactNode } from 'react';

/**
 * The heading of a sign-in step or of a page. It takes focus when it appears, so keyboard and
 * screen reader users land in the new step or page, never on the body after a navigation, and
 * Tab continues from it. It focuses once per mount; give each step or page its own key so a
 * change always mounts a new heading.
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
