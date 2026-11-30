import { expect, it } from 'vitest';

const { parseApiPort } = await import(new URL('../dist/port.js', import.meta.url).href) as typeof import('../src/port.js');

it('uses port 3000 when the environment variable is unset', () => {
  expect(parseApiPort(undefined)).toBe(3000);
});

it.each([
  ['0', 0], ['1', 1], ['3000', 3000], ['003000', 3000], ['65535', 65535],
])('accepts decimal port %j', (value, expected) => {
  expect(parseApiPort(value)).toBe(expected);
});

it.each([
  '', ' \t', ' 3000', '3000\n', '-1', '1.5', 'abc', '65536', '0x50', '1e3', '+1',
])('rejects explicit port %j', (value) => {
  expect(() => parseApiPort(value)).toThrow(/CONGELATOR_API_PORT.*0 and 65535/);
});
