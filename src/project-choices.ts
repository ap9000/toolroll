/** Only compare projects the caller can see. Use the path when the parent is ambiguous too. */
export function projectChoices(projects: readonly { path: string; name: string }[]) {
  const counts = new Map<string, number>();
  for (const { name } of projects) counts.set(name, (counts.get(name) ?? 0) + 1);
  const labels = new Set<string>(), ambiguous = new Set<string>();
  const choices = projects.map(({ path, name }) => {
    const parent = path.split(/[\\/]/).filter(Boolean).at(-2) ?? path;
    const label = counts.get(name) === 1 ? name : `${name} (${parent})`;
    if (labels.has(label)) ambiguous.add(label);
    labels.add(label);
    return { value: path, label };
  });
  return choices.map(item => ambiguous.has(item.label) ? { ...item, label: item.value } : item);
}
