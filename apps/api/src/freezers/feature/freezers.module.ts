import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header,
  Inject, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Req, UnauthorizedException,
} from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { arraySchema, jsonOperation, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import { freezerInputs } from './freezer-contract.js';
import { Freezers } from '../application/freezers.js';
import type { ChangeResult } from '../application/freezers.js';
import { InvalidFreezerInput } from '../domain/freezer.js';
import { PostgresFreezerStore } from '../infrastructure/postgres-freezer-store.js';

export interface FreezerFeatureOptions {
  pool: Pool;
  origin: string;
  resolveActor(headers: Request['headers']): Promise<string | null>;
}

const accessToken = Symbol('FreezerAccess');

function fields<Shape extends Record<string, unknown>>(body: unknown, properties: Shape) {
  const allowed = Object.keys(properties);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new BadRequestException('Invalid freezer request');
  }
  return body as Partial<Record<keyof Shape, unknown>>;
}

@Controller('api/households/:householdId/freezers')
class FreezersController {
  private readonly parseUuid = new ParseUUIDPipe();

  constructor(
    private readonly freezers: Freezers,
    @Inject(accessToken) private readonly access: FreezerFeatureOptions,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listFreezers', 200, arraySchema(schemaRef('Freezer')))
  async list(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.actor(request);
    const freezers = await this.freezers.list(actor, await this.uuid(id));
    if (!freezers) throw new NotFoundException();
    return freezers;
  }

  @Get(':freezerId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('getFreezer', 200, schemaRef('FreezerDetail'))
  async find(@Req() request: Request, @Param() ids: { householdId: string; freezerId: string }) {
    const actor = await this.actor(request);
    const result = await this.freezers.find(actor, await this.uuid(ids.householdId), await this.uuid(ids.freezerId));
    if (!result) throw new NotFoundException();
    return result;
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('createFreezer', 201, schemaRef('FreezerDetail'), freezerInputs.create)
  async create(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    const { name, template } = fields(body, freezerInputs.create.properties);
    try {
      const result = await this.freezers.create(actor, await this.uuid(id), name, template);
      if (!result) throw new NotFoundException();
      return result;
    } catch (error) {
      if (error instanceof InvalidFreezerInput) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Patch(':freezerId')
  @jsonOperation('renameFreezer', 204, undefined, freezerInputs.rename)
  async rename(@Req() request: Request, @Param() ids: { householdId: string; freezerId: string }, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    const { name } = fields(body, freezerInputs.rename.properties);
    const householdId = await this.uuid(ids.householdId);
    const freezerId = await this.uuid(ids.freezerId);
    await this.change(this.freezers.rename(actor, householdId, freezerId, name));
  }

  @Post(':freezerId/locations')
  @jsonOperation('addLocation', 201, objectSchema({ id: textField }), freezerInputs.newLocation)
  async addLocation(
    @Req() request: Request, @Param() ids: { householdId: string; freezerId: string }, @Body() body: unknown,
  ) {
    const actor = await this.actor(request, true);
    const { name, parentId } = fields(body, freezerInputs.newLocation.properties);
    const householdId = await this.uuid(ids.householdId);
    const freezerId = await this.uuid(ids.freezerId);
    const parent = await this.uuid(parentId);
    const result = await this.change(this.freezers.add(actor, householdId, freezerId, parent, name));
    return { id: result.createdId };
  }

  @Patch(':freezerId/locations/:locationId')
  @jsonOperation('editLocation', 204, undefined, { oneOf: [freezerInputs.renameLocation, freezerInputs.moveLocation] })
  async editLocation(
    @Req() request: Request, @Param() ids: { householdId: string; freezerId: string; locationId: string },
    @Body() body: unknown,
  ) {
    const actor = await this.actor(request, true);
    const change = fields(body, { ...freezerInputs.renameLocation.properties, ...freezerInputs.moveLocation.properties });
    if (Object.keys(change).length !== 1) throw new BadRequestException('Provide either a name or a parent');
    const householdId = await this.uuid(ids.householdId);
    const freezerId = await this.uuid(ids.freezerId);
    const locationId = await this.uuid(ids.locationId);
    await this.change(Object.hasOwn(change, 'name')
      ? this.freezers.renameLocation(actor, householdId, freezerId, locationId, change.name)
      : this.freezers.move(actor, householdId, freezerId, locationId, await this.uuid(change.parentId)));
  }

  @Delete(':freezerId/locations/:locationId')
  @jsonOperation('removeLocation', 204)
  async removeLocation(@Req() request: Request, @Param() ids: { householdId: string; freezerId: string; locationId: string }) {
    const actor = await this.actor(request, true);
    const householdId = await this.uuid(ids.householdId);
    const freezerId = await this.uuid(ids.freezerId);
    const locationId = await this.uuid(ids.locationId);
    await this.change(this.freezers.remove(actor, householdId, freezerId, locationId));
  }

  private async change(operation: Promise<ChangeResult>) {
    try {
      const result = await operation;
      if (result.status === 'done') return result;
      if (result.status === 'unavailable') throw new NotFoundException();
      throw new ConflictException('Invalid freezer structure change');
    } catch (error) {
      if (error instanceof InvalidFreezerInput) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private async uuid(value: unknown) {
    if (typeof value !== 'string') throw new BadRequestException('Provide a UUID');
    const id = await this.parseUuid.transform(value, { type: 'param' });
    if (!id) throw new BadRequestException('Provide a UUID');
    return id;
  }

  private async actor(request: Request, mutation = false) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (mutation && request.get('origin') !== this.access.origin) {
      throw new ForbiddenException('Freezer changes require the app origin');
    }
    return actor;
  }
}

@Module({})
export class FreezersModule {
  static register(options: FreezerFeatureOptions): DynamicModule {
    return {
      module: FreezersModule,
      controllers: [FreezersController],
      providers: [
        { provide: Freezers, useValue: new Freezers(new PostgresFreezerStore(options.pool)) },
        { provide: accessToken, useValue: options },
      ],
    };
  }
}
