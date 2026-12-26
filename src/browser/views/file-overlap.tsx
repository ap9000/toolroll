/** One secondary line, allowed to wrap even a single long file name. */
export function FileOverlap({ line }: { line: string | undefined }) {
  return line ? <span data-file-overlap className="block min-w-0 basis-full text-caption text-muted-foreground [overflow-wrap:anywhere]">{line}</span> : null;
}
