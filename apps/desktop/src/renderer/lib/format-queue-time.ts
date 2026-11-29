// zeenha fork: use the same local retry-time formatting on the banner and cards.
export function formatUntil(until: number, locale: string): string {
  const date = new Date(until);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
