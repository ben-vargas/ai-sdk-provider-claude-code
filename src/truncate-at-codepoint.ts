/**
 * Prefix of at most `max` UTF-16 code units that does not split a surrogate
 * pair. When unit `max - 1` is a high surrogate, the cut backs off by one so
 * the kept prefix never ends in a lone surrogate: a lone surrogate is not
 * well-formed UTF-16, and stores such as PostgreSQL JSONB reject the value
 * (SQLSTATE 22P02).
 */
export function sliceUnitsWellFormed(value: string, max: number): string {
  if (value.length <= max) return value;
  const unit = value.charCodeAt(max - 1);
  return value.slice(0, unit >= 0xd800 && unit <= 0xdbff ? max - 1 : max);
}
