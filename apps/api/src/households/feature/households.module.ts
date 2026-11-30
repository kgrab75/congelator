import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Inject, Module, NotFoundException,
  Param, ParseUUIDPipe, Post, Req, UnauthorizedException,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { Households } from '../application/households.js';
import { InvalidHouseholdName } from '../domain/household-name.js';
import { PostgresHouseholdStore } from '../infrastructure/postgres-household-store.js';

interface HouseholdAccess {
  origin: string;
  resolveActor(headers: Request['headers']): Promise<string | null>;
}

export interface HouseholdFeatureOptions extends HouseholdAccess {
  pool: Pool;
}

const accessToken = Symbol('HouseholdAccess');

@Controller('api/households')
class HouseholdsController {
  private readonly parseId = new ParseUUIDPipe();

  constructor(
    private readonly households: Households,
    @Inject(accessToken) private readonly access: HouseholdAccess,
  ) {}

  @Post()
  async create(@Req() request: Request, @Body() body: unknown) {
    const actor = await this.requireActor(request);
    if (request.get('origin') !== this.access.origin) {
      throw new ForbiddenException('Household creation requires the app origin');
    }
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name')) {
      throw new BadRequestException('Provide the household name only');
    }
    try {
      return await this.households.create(actor, (body as { name: unknown }).name);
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
    const householdId = await this.parseId.transform(id, { type: 'param' });
    if (!householdId) throw new BadRequestException('Provide a household UUID');
    const membership = await this.households.find(actor, householdId);
    if (!membership) throw new NotFoundException();
    return membership;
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
    return {
      module: HouseholdsModule,
      controllers: [HouseholdsController],
      providers: [
        { provide: Households, useValue: new Households(new PostgresHouseholdStore(pool)) },
        { provide: accessToken, useValue: { origin, resolveActor } satisfies HouseholdAccess },
      ],
    };
  }
}
