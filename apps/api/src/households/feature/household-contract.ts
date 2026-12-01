import { emailField, objectSchema, textField, timestampField } from '../../http/public-contract.js';
import type { HouseholdMember, HouseholdMembership } from '../application/households.js';
import type { HouseholdLifecycle } from '../application/household-lifecycle.js';
import type { Invitations } from '../application/invitations.js';

type IssuedInvitation = NonNullable<Awaited<ReturnType<Invitations['issue']>>>;
type DeletionConfirmation = NonNullable<Awaited<ReturnType<HouseholdLifecycle['prepareDeletion']>>>;

const role = { type: 'string', enum: ['OWNER', 'MEMBER'] satisfies HouseholdMembership['role'][] };
const member = { id: textField, name: textField, role } satisfies Record<keyof HouseholdMember, object>;
const household = { ...member, createdAt: timestampField } satisfies Record<keyof HouseholdMembership, object>;
const invitation = { code: textField, expiresAt: timestampField } satisfies Record<keyof IssuedInvitation, object>;
const deletion = { ...invitation, name: textField } satisfies Record<keyof DeletionConfirmation, object>;

export const householdSchemas = {
  Household: objectSchema(household),
  Member: objectSchema(member),
  Invitation: objectSchema(invitation),
  DeletionConfirmation: objectSchema(deletion),
};

export const householdInputs = {
  create: ['name', textField],
  invite: ['email', emailField],
  transfer: ['recipientUserId', textField],
  remove: ['memberUserId', textField],
  code: ['code', textField],
} as const;

export function singleFieldSchema([name, schema]: typeof householdInputs[keyof typeof householdInputs]) {
  return objectSchema({ [name]: schema });
}
