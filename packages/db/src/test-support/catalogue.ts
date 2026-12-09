// Event types for the store's own tests, so they need not depend on real payload schemas.
import { eventType, type EventCatalogue } from '@crewboard/domain';
import { z } from 'zod';

/** Accepts any payload the store's JSON checks let through. */
const anyPayload = eventType(z.unknown());

const renamedV1 = z.strictObject({ name_id: z.string() });

export const testCatalogue = {
  'example.recorded': anyPayload,
  'example_item.added': anyPayload,
  'example.renamed': eventType(renamedV1),
} as const satisfies EventCatalogue;

/** The same catalogue after `example.renamed` gained a second version. */
export const nextTestCatalogue = {
  ...testCatalogue,
  'example.renamed': eventType(renamedV1).next(
    z.strictObject({ subject: z.strictObject({ id: z.string() }) }),
    (v1) => ({ subject: { id: v1.name_id } }),
  ),
} as const satisfies EventCatalogue;
