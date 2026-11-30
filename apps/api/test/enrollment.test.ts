import { expect, it } from 'vitest';
import { createEnrollmentPolicy } from '../src/auth/application/enrollment.ts';

it('allows only explicitly approved addresses, normalized as Better Auth emails', () => {
  const allows = createEnrollmentPolicy(['  Approved@Example.Test ']);
  expect(allows('approved@example.test')).toBe(true);
  expect(allows('approved+alias@example.test')).toBe(false);
  expect(allows('another@example.test')).toBe(false);
  expect(createEnrollmentPolicy([])('approved@example.test')).toBe(false);
});
