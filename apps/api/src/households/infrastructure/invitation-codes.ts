import { createHash, randomBytes } from 'node:crypto';
import type { InvitationCodes } from '../application/invitations.js';

export const invitationCodes: InvitationCodes = {
  generate: () => randomBytes(32).toString('base64url'),
  hash: (code) => createHash('sha256').update(code, 'ascii').digest('hex'),
};
