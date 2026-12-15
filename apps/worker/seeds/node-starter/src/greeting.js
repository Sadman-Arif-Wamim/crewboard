/**
 * Greets someone by name.
 *
 * @param {string} name
 * @returns {string}
 */
export function greeting(name) {
  const trimmed = name.trim();
  if (trimmed === '') {
    throw new RangeError('A name is needed to greet someone.');
  }
  return `Hello, ${trimmed}!`;
}
