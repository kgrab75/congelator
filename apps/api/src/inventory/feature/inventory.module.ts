import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Module, NotFoundException, Param, ParseUUIDPipe, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { FreezerFeatureOptions } from '../../freezers/feature/freezers.module.js';
import { jsonOperation, schemaRef } from '../../http/public-contract.js';
import { Inventory } from '../application/inventory.js';
import { InvalidStock, withdrawalOperations } from '../domain/stock.js';
import { PostgresInventoryStore } from '../infrastructure/postgres-inventory-store.js';
import { addStockInput, changeStockInput, stockList } from './inventory-contract.js';

const token = Symbol('InventoryAccess');
@Controller('api/households/:householdId/stock')
class InventoryController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(private readonly inventory: Inventory, @Inject(token) private readonly access: FreezerFeatureOptions) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listStock', 200, stockList)
  async list(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.actor(request);
    const stock = await this.inventory.list(actor, await this.uuid(id));
    if (!stock) throw new NotFoundException();
    return stock;
  }
  @Post()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('addStock', 201, schemaRef('StockEntry'), addStockInput)
  async add(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'commandId,freezerId,locationId,productId,quantity') throw new BadRequestException();
    const input = body as Record<string, unknown>;
    try {
      const result = await this.inventory.add(actor, await this.uuid(id), await this.uuid(input.commandId), {
        productId: await this.uuid(input.productId), freezerId: await this.uuid(input.freezerId),
        locationId: await this.uuid(input.locationId), quantity: input.quantity,
      });
      if (result.status === 'unavailable') throw new NotFoundException();
      if (result.status === 'conflict') throw new ConflictException('Command ID already used');
      return result.stock;
    } catch (error) { if (error instanceof InvalidStock) throw new BadRequestException(error.message); throw error; }
  }
  @Post('changes')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('changeStock', 204, undefined, changeStockInput)
  async change(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException();
    const input = body as Record<string, unknown>;
    const keys = Object.keys(input).sort().join(',');
    const reason = withdrawalOperations.find((value) => value === input.operation);
    if (input.operation === 'MOVE'
      ? keys !== 'commandId,freezerId,locationId,operation,positionId,sourceFreezerId,sourceLocationId'
      : !reason || keys !== 'amount,commandId,operation,positionId,sourceFreezerId,sourceLocationId') throw new BadRequestException();

    const selection = {
      positionId: await this.uuid(input.positionId), sourceFreezerId: await this.uuid(input.sourceFreezerId),
      sourceLocationId: await this.uuid(input.sourceLocationId),
    };
    const householdId = await this.uuid(id);
    const commandId = await this.uuid(input.commandId);
    try {
      const result = await this.inventory.change(actor, householdId, commandId, reason
        ? { ...selection, operation: reason, amount: input.amount }
        : { ...selection, operation: 'MOVE', freezerId: await this.uuid(input.freezerId), locationId: await this.uuid(input.locationId) });
      if (result.status === 'unavailable') throw new NotFoundException();
      if (result.status === 'conflict') throw new ConflictException();
    } catch (error) {
      if (error instanceof InvalidStock) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private async uuid(value: unknown) {
    if (typeof value !== 'string') throw new BadRequestException();
    const id = await this.parseUuid.transform(value, { type: 'param' });
    if (!id) throw new BadRequestException();
    return id.toLowerCase();
  }
  private async actor(request: Request, mutation = false) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (mutation && request.get('origin') !== this.access.origin) throw new ForbiddenException();
    return actor;
  }
}
@Module({})
export class InventoryModule {
  static register(options: FreezerFeatureOptions): DynamicModule {
    return { module: InventoryModule, controllers: [InventoryController], providers: [
      { provide: Inventory, useValue: new Inventory(new PostgresInventoryStore(options.pool)) },
      { provide: token, useValue: options },
    ] };
  }
}
