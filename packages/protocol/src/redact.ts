// Redaction of known secret values (TEAMS-DESIGN §7, step 7). The values are the ones delivered to the run that produced
// the text. Only exact copies are replaced: a value the run transformed (base64, hashed, split, URL-encoded) is not
// recognised. A value shorter than 8 characters is left alone, so a short value such as a region name does not scrub
// ordinary text.

/** `text` with every copy of each value of at least 8 characters replaced by `[redacted]`, longest value first so a
 * value containing another is replaced whole. The workspace hub's lifecycle wrapper embeds this function's source, so
 * it refers to nothing outside its own body. */
export function redactKnown(text: string, values: Iterable<string>): string {
  const known = [...new Set(values)].filter(value => value.length >= 8).sort((left, right) => right.length - left.length);
  let result = text;
  for (const value of known) result = result.split(value).join('[redacted]');
  return result;
}
