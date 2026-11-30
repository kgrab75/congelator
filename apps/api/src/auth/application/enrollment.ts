export function createEnrollmentPolicy(addresses: readonly string[]) {
  const normalize = (email: string) => email.trim().toLowerCase();
  const approved = new Set(addresses.map(normalize));
  return (email: string) => approved.has(normalize(email));
}
