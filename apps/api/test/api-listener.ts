export function reportedApiAddress(line: string) {
  try {
    const record = JSON.parse(line) as { event?: string; port?: number };
    const port = record.port;
    if (record.event === 'api.listening' && port && Number.isInteger(port) && port > 0 && port <= 65535) {
      return `http://127.0.0.1:${port}`;
    }
  } catch {
    // Diagnostic output does not announce a listening address.
  }
}
