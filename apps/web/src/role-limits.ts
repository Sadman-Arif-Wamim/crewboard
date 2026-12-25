// What one run of a role may use, as the Agents page shows and edits it (ADR 0049).

/** What a run of a role may use at most, in the order the page shows it (ADR 0049). */
export const runLimits = [
  { name: 'time_minutes', label: 'Time, in minutes', unit: 'minutes', max: 110 },
  { name: 'steps', label: 'Steps', unit: 'steps', max: 10_000 },
  { name: 'output_mib', label: 'Output, in MiB', unit: 'MiB of output', max: 256 },
] as const;
export type LimitName = (typeof runLimits)[number]['name'];
export type RunLimits = Readonly<Record<LimitName, number>>;
export type TypedLimits = Readonly<Record<LimitName, string>>;

/** A role's limits in a line, such as "60 minutes, 300 steps, 64 MiB of output". */
export function limitsText(limits: RunLimits): string {
  return runLimits
    .map(({ name, unit }) => `${limits[name].toLocaleString('en')} ${unit}`)
    .join(', ');
}

export function typedLimits(limits: RunLimits): TypedLimits {
  return {
    time_minutes: String(limits.time_minutes),
    steps: String(limits.steps),
    output_mib: String(limits.output_mib),
  };
}

/** Which limit was typed wrong, and what to do about it. */
export interface LimitError {
  readonly limit: LimitName;
  readonly message: string;
}

/** The limits a person typed, or the first that is wrong and why. */
export function parseLimits(
  typed: TypedLimits,
): { readonly ok: true; readonly limits: RunLimits } | ({ readonly ok: false } & LimitError) {
  const wrong = runLimits.find(({ name, max }) => {
    const text = typed[name].trim();
    return !/^[0-9]{1,6}$/.test(text) || Number(text) < 1 || Number(text) > max;
  });
  if (wrong !== undefined) {
    const most = wrong.max.toLocaleString('en');
    const message = `${wrong.label}: give a whole number from 1 to ${most}.`;
    return { ok: false, limit: wrong.name, message };
  }
  return {
    ok: true,
    limits: {
      time_minutes: Number(typed.time_minutes),
      steps: Number(typed.steps),
      output_mib: Number(typed.output_mib),
    },
  };
}
