/** One CSV field: quotes doubled, and text a spreadsheet would run as a formula neutralised. */
export const csvCell = (value: unknown): string => {
  if (typeof value === 'number') return String(value)
  let text = String(value ?? '')
  // "+12.5%" and "-2" are plain numbers, not formulas
  if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?\d+(\.\d+)?%?$/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export const csvRow = (values: unknown[]): string => values.map(csvCell).join(',')

/** Change against the previous period; "0%" when there is nothing to compare with. */
export const growthText = (current: number, previous: number): string => {
  if (!previous) return '0%'
  const change = ((current - previous) / previous) * 100
  return `${change >= 0 ? '+' : ''}${change.toFixed(1)}%`
}
