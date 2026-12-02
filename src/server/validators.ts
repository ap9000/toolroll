/**
 * A workspace read's validator (its ETag). Weak, always: it is taken over the page's content before the body is masked
 * (csrf-mask.ts) and encoded (compress.ts), so the same validator stands for bodies whose bytes differ, which a strong
 * one may not (RFC 9110 §8.8.1). Compared weakly: `W/` on either side is ignored, and a list matches on any member.
 */
export const weakValidator = (opaque: string): string => `W/"${opaque}"`;
export function validatorMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined || header === '') return false;
  const bare = (one: string) => one.trim().replace(/^W\//, '');
  const want = bare(etag);
  return header.split(',').some(one => bare(one) === want);
}
