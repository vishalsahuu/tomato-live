/** PostgreSQL jsonb cannot store the NUL character, in keys or values. Iterative, so deep nesting cannot overflow the stack. */
export function containsNul(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string') {
      if (next.includes('\0')) return true;
    } else if (next && typeof next === 'object') {
      for (const [key, child] of Object.entries(next)) pending.push(key, child);
    }
  }
  return false;
}
