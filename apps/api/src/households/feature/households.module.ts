import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Header, HttpCode, Inject, Module,
  NotFoundException, Param, ParseUUIDPipe, Post, Req, UnauthorizedException,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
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

function onlyField(body: unknown, key: string): unknown {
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
    @Inject(accessToken) private readonly access: HouseholdAccess,
  ) {}

  @Post()
  async create(@Req() request: Request, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household creation requires the app origin');
    const name = onlyField(body, 'name');
    if (name === undefined) throw new BadRequestException('Provide the household name only');
    try {
      return await this.households.create(actor, name);
    } catch (error) {
      if (error instanceof InvalidHouseholdName) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Get()
  async list(@Req() request: Request) {
    return this.households.list(await this.requireActor(request));
  }

  @Get(':id')
  async find(@Req() request: Request, @Param('id') id: string) {
    const actor = await this.requireActor(request);
    const householdId = await this.parseHouseholdId(id);
    const membership = await this.households.find(actor, householdId);
    if (!membership) throw new NotFoundException();
    return membership;
  }

  @Post(':id/invitations')
  @Header('Cache-Control', 'no-store')
  async invite(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household invitations require the app origin');
    const householdId = await this.parseHouseholdId(id);
    try {
      const invitation = await this.invitations.issue(actor, householdId, onlyField(body, 'email'));
      if (!invitation) throw new NotFoundException();
      return invitation;
    } catch (error) {
      if (error instanceof InvalidInvitationEmail) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post(':id/ownership-transfer')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async transferOwnership(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Ownership transfer requires the app origin');
    const householdId = await this.parseHouseholdId(id);
    try {
      if (!await this.households.transferOwnership(actor, householdId, onlyField(body, 'recipientUserId'))) {
        throw new NotFoundException();
      }
    } catch (error) {
      if (error instanceof InvalidOwnershipRecipient) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post('invitations/accept')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async acceptInvitation(@Req() request: Request, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request, 'Household invitations require the app origin');
    const membership = await this.invitations.accept(actor, onlyField(body, 'code'));
    if (!membership) throw new NotFoundException();
    return membership;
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
        { provide: accessToken, useValue: { origin, resolveActor } satisfies HouseholdAccess },
      ],
    };
  }
}
