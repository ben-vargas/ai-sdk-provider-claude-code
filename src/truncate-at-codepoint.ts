/**
 * Prefix of at most `max` UTF-16 code units that does not split a surrogate
 * pair. Non-positive or `NaN` limits return `''`, `Infinity` returns `value`,
 * and finite fractional limits are truncated toward zero. When the last kept
 * unit would be a high surrogate, the cut backs off by one so truncation never
 * creates a lone surrogate at the cut: a lone surrogate is not well-formed
 * UTF-16, and stores such as PostgreSQL JSONB reject the value (SQLSTATE
 * 22P02). Any pre-existing lone surrogates elsewhere in `value` are left as is.
 */
export function sliceUnitsWellFormed(value: string, max: number): string {
  const limit = Number.isFinite(max) ? Math.trunc(max) : max === Infinity ? value.length : 0;
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  const unit = value.charCodeAt(limit - 1);
  return value.slice(0, unit >= 0xd800 && unit <= 0xdbff ? limit - 1 : limit);
}
