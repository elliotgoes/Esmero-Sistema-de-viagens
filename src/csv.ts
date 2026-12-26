export function csvSafeCell(value: unknown, separator = ','): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^(?:[\t\r]|\s*[=+\-@])/.test(text)) text = "'" + text;
  return text.includes(separator) || /["\r\n]/.test(text)
    ? '"' + text.replace(/"/g, '""') + '"'
    : text;
}
