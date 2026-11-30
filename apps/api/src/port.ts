export function parseApiPort(value: string | undefined): number {
  if (value === undefined) {
    return 3000;
  }

  const port = Number(value);
  if (value === '' || /[^0-9]/.test(value) || port > 65535) {
    throw new Error('CONGELATOR_API_PORT must contain only decimal digits and be between 0 and 65535.');
  }

  return port;
}
