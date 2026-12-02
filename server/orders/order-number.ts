export function parseOrderNumber(value: string) {
  const digits = value.trim().replace(/^#/, "");
  return /^[1-9]\d{7}$/.test(digits) ? Number(digits) : undefined;
}
