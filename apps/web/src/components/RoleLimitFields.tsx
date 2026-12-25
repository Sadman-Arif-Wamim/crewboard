import { runLimits, type LimitError, type LimitName, type TypedLimits } from '../role-limits.ts';

/** What one run of the role may use: three numbers in a group of their own. */
export function RoleLimitFields({
  field,
  name: role,
  typed,
  error,
  onType,
}: {
  readonly field: string;
  /** The role's name, for people. */
  readonly name: string;
  readonly typed: TypedLimits;
  readonly error: LimitError | undefined;
  readonly onType: (limit: LimitName, text: string) => void;
}) {
  return (
    <fieldset className="agents-limits">
      <legend className="agents-muted">{`Most that one ${role} run may use`}</legend>
      {runLimits.map(({ name, label }) => {
        const isWrong = error?.limit === name;
        return (
          <div key={name} className="agents-field">
            <label htmlFor={`${field}-${name}`}>{label}</label>
            <input
              id={`${field}-${name}`}
              className="agents-input mono"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={typed[name]}
              aria-invalid={isWrong ? true : undefined}
              aria-describedby={isWrong ? `${field}-limit-error` : undefined}
              onChange={(event) => {
                onType(name, event.target.value);
              }}
            />
          </div>
        );
      })}
      {error === undefined ? null : (
        <span id={`${field}-limit-error`} className="agents-field-error">
          {error.message}
        </span>
      )}
    </fieldset>
  );
}
