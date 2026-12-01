import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Module,
  NotFoundException, Param, ParseUUIDPipe, Post, Req, UnauthorizedException,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { arraySchema, jsonOperation, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import { householdInputs, singleFieldSchema } from './household-contract.js';
import { HouseholdLifecycle } from '../application/household-lifecycle.js';
import { Households } from '../application/households.js';
import { Invitations } from '../application/invitations.js';
import { InvalidHouseholdName } from '../domain/household-name.js';
import { InvalidInvitationEmail } from '../domain/invitation.js';
import { InvalidOwnershipRecipient } from '../domain/ownership-transfer.js';
import { invitationCodes } from '../infrastructure/invitation-codes.js';
import { PostgresHouseholdStore } from '../infrastructure/postgres-household-store.js';

interface HouseholdAccess {
  origin: string;
  resolveActor(headers: Request['headers']): Promise<string | null>;
}

export interface HouseholdFeatureOptions extends HouseholdAccess {
  pool: Pool;
}

const accessToken = Symbol('HouseholdAccess');

function onlyField(body: unknown, [key]: typeof householdInputs[keyof typeof householdInputs]): unknown {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !Object.hasOwn(body, key)) {
    return undefined;
  }
  return (body as Record<string, unknown>)[key];
}

@Controller('api/households')
class HouseholdsController {
  private readonly parseId = new ParseUUIDPipe();

  constructor(
    private readonly households: Households,
    private readonly invitations: Invitations,
    private readonly lifecycle: HouseholdLifecycle,
    @Inject(accessToken) private readonly access: HouseholdAccess,
  ) {}

  @Post()
  @jsonOperation('createHousehold', 201, schemaRef('Household'), singleFieldSchema(householdInputs.create))
  async create(@Req() request: Request, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household creation requires the app origin');
    const name = onlyField(body, householdInputs.create);
    if (name === undefined) throw new BadRequestException('Provide the household name only');
    try {
      return await this.households.create(actor, name);
    } catch (error) {
      if (error instanceof InvalidHouseholdName) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listHouseholds', 200, arraySchema(schemaRef('Household')))
  async list(@Req() request: Request) {
    return this.households.list(await this.requireActor(request));
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('getHousehold', 200, schemaRef('Household'))
  async find(@Req() request: Request, @Param('id') id: string) {
    const actor = await this.requireActor(request);
    const householdId = await this.parseHouseholdId(id);
    const membership = await this.households.find(actor, householdId);
    if (!membership) throw new NotFoundException();
    return membership;
  }

  @Get(':id/members')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listMembers', 200, arraySchema(schemaRef('Member')))
  async members(@Req() request: Request, @Param('id') id: string) {
    const actor = await this.requireActor(request);
    const members = await this.households.members(actor, await this.parseHouseholdId(id));
    if (!members) throw new NotFoundException();
    return members;
  }

  @Post(':id/invitations')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('issueInvitation', 201, schemaRef('Invitation'), singleFieldSchema(householdInputs.invite))
  async invite(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household invitations require the app origin');
    const householdId = await this.parseHouseholdId(id);
    try {
      const invitation = await this.invitations.issue(actor, householdId, onlyField(body, householdInputs.invite));
      if (!invitation) throw new NotFoundException();
      return invitation;
    } catch (error) {
      if (error instanceof InvalidInvitationEmail) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post(':id/ownership-transfer')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('transferOwnership', 204, undefined, singleFieldSchema(householdInputs.transfer))
  async transferOwnership(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Ownership transfer requires the app origin');
    const householdId = await this.parseHouseholdId(id);
    try {
      if (!await this.households.transferOwnership(actor, householdId, onlyField(body, householdInputs.transfer))) {
        throw new NotFoundException();
      }
    } catch (error) {
      if (error instanceof InvalidOwnershipRecipient) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post('invitations/accept')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('acceptInvitation', 200, objectSchema({ householdId: textField }), singleFieldSchema(householdInputs.code))
  async acceptInvitation(@Req() request: Request, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household invitations require the app origin');
    const membership = await this.invitations.accept(actor, onlyField(body, householdInputs.code));
    if (!membership) throw new NotFoundException();
    return membership;
  }

  @Post(':id/member-removal')
  @jsonOperation('removeMember', 204, undefined, singleFieldSchema(householdInputs.remove))
  async removeMember(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Membership removal requires the app origin');
    const householdId = await this.parseHouseholdId(id);
    try {
      const result = await this.lifecycle.removeMember(actor, householdId, onlyField(body, householdInputs.remove));
      if (result !== 'ended') throw new NotFoundException();
    } catch (error) {
      if (error instanceof InvalidOwnershipRecipient) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post(':id/leave')
  @jsonOperation('leaveHousehold', 204)
  async leave(@Req() request: Request, @Param('id') id: string) {
    const actor = await this.requireMutationActor(request, 'Membership departure requires the app origin');
    const result = await this.lifecycle.leave(actor, await this.parseHouseholdId(id));
    if (result === 'transfer_required') throw new ConflictException('Transfer ownership before leaving the household');
    if (result !== 'ended') throw new NotFoundException();
  }

  @Post(':id/deletion-confirmation')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('prepareDeletion', 201, schemaRef('DeletionConfirmation'))
  async prepareDeletion(@Req() request: Request, @Param('id') id: string) {
    const actor = await this.requireMutationActor(request, 'Deletion confirmation requires the app origin');
    const confirmation = await this.lifecycle.prepareDeletion(actor, await this.parseHouseholdId(id));
    if (!confirmation) throw new NotFoundException();
    return confirmation;
  }

  @Post(':id/deletion')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('deleteHousehold', 204, undefined, singleFieldSchema(householdInputs.code))
  async deleteHousehold(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household deletion requires the app origin');
    if (!await this.lifecycle.confirmDeletion(actor, await this.parseHouseholdId(id), onlyField(body, householdInputs.code))) {
      throw new NotFoundException();
    }
  }

  private async parseHouseholdId(id: string) {
    const householdId = await this.parseId.transform(id, { type: 'param' });
    if (!householdId) throw new BadRequestException('Provide a household UUID');
    return householdId;
  }

  private async requireMutationActor(request: Request, originError: string) {
    const actor = await this.requireActor(request);
    if (request.get('origin') !== this.access.origin) throw new ForbiddenException(originError);
    return actor;
  }

  private async requireActor(request: Request) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    return actor;
  }
}

@Module({})
export class HouseholdsModule {
  static register({ pool, origin, resolveActor }: HouseholdFeatureOptions): DynamicModule {
    const store = new PostgresHouseholdStore(pool);
    return {
      module: HouseholdsModule,
      controllers: [HouseholdsController],
      providers: [
        { provide: Households, useValue: new Households(store) },
        { provide: Invitations, useValue: new Invitations(store, invitationCodes) },
        { provide: HouseholdLifecycle, useValue: new HouseholdLifecycle(store, invitationCodes) },
        { provide: accessToken, useValue: { origin, resolveActor } satisfies HouseholdAccess },
      ],
    };
  }
}
