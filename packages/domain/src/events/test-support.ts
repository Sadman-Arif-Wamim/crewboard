// An invented event type with three versions, so upcasting can be tested before any real type
// has a second version.
import { z } from 'zod';
import { eventType, type EventCatalogue } from './catalogue.ts';

const role = z.enum(['owner', 'member']);

export const exampleCatalogue = {
  'example.member_joined': eventType(z.strictObject({ user_id: z.string() }))
    .next(z.strictObject({ user_id: z.string(), role }), (v1) => ({
      ...v1,
      role: 'member' as const,
    }))
    .next(z.strictObject({ member: z.strictObject({ user_id: z.string(), role }) }), (v2) => ({
      member: { user_id: v2.user_id, role: v2.role },
    })),
} as const satisfies EventCatalogue;
