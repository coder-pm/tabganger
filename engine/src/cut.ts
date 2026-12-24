/** The start of a text, without half a character at its end. */
export function cut(text: string, limit: number): string {
  if (text.length <= limit) return text
  const start = text.slice(0, limit)
  return /[\ud800-\udbff]$/.test(start) ? start.slice(0, -1) : start
}
