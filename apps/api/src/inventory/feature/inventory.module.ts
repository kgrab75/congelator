import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Inject, Module, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { FreezerFeatureOptions } from '../../freezers/feature/freezers.module.js';
import { jsonOperation, schemaRef } from '../../http/public-contract.js';
import { equivalenceScopes, Inventory } from '../application/inventory.js';
import { InvalidStock, withdrawalOperations } from '../domain/stock.js';
import { PostgresInventoryStore } from '../infrastructure/postgres-inventory-store.js';
import { addStockInput, changeStockInput, stockEquivalences, stockHistory, stockList, stockTotals } from './inventory-contract.js';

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
  @Get('totals')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listStockTotals', 200, stockTotals)
  async totals(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.actor(request);
    const totals = await this.inventory.totals(actor, await this.uuid(id));
    if (!totals) throw new NotFoundException();
    return totals;
  }
  @Get('history')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listStockHistory', 200, stockHistory)
  async history(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.actor(request);
    const entries = await this.inventory.history(actor, await this.uuid(id));
    if (!entries) throw new NotFoundException();
    return entries;
  }
  @Get('equivalences')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listStockEquivalences', 200, stockEquivalences)
  async equivalences(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.actor(request);
    const rules = await this.inventory.listEquivalences(actor, await this.uuid(id));
    if (!rules) throw new NotFoundException();
    return rules;
  }
  @Put('equivalences/:scope/:targetId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('setStockEquivalence', 204, undefined, schemaRef('StockEquivalence'))
  async setEquivalence(@Req() request: Request, @Param() params: { householdId: string; scope: string; targetId: string }, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    try {
      if (!await this.inventory.setEquivalence(actor, await this.uuid(params.householdId),
        this.scope(params.scope), await this.uuid(params.targetId), body)) throw new NotFoundException();
    } catch (error) {
      if (error instanceof InvalidStock) throw new BadRequestException(error.message);
      throw error;
    }
  }
  @Delete('equivalences/:scope/:targetId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('clearStockEquivalence', 204)
  async clearEquivalence(@Req() request: Request, @Param() params: { householdId: string; scope: string; targetId: string }) {
    const actor = await this.actor(request, true);
    if (!await this.inventory.clearEquivalence(actor, await this.uuid(params.householdId),
      this.scope(params.scope), await this.uuid(params.targetId))) throw new NotFoundException();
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

  @Post('split')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('splitStock', 204, undefined, schemaRef('SplitStockInput'))
  async split(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'commandId,positionId,quantities,sourceFreezerId,sourceLocationId') throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (!Array.isArray(input.quantities) || input.quantities.length < 2 || input.quantities.length > 100
      || !input.quantities.every((value: unknown) => typeof value === 'string')) throw new BadRequestException();
    const result = await this.inventory.split(actor, await this.uuid(id), await this.uuid(input.commandId), {
      positionId: await this.uuid(input.positionId), sourceFreezerId: await this.uuid(input.sourceFreezerId),
      sourceLocationId: await this.uuid(input.sourceLocationId), quantities: input.quantities,
    });
    if (result.status === 'unavailable') throw new NotFoundException();
    if (result.status === 'conflict') throw new ConflictException();
  }

  @Post('corrections')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('correctStock', 204, undefined, schemaRef('CorrectStockInput'))
  async correct(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'commandId,expectedVersion,positionId,quantity') throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion)
      || input.expectedVersion < 1 || input.expectedVersion > 2147483647) throw new BadRequestException();
    try {
      const result = await this.inventory.correct(actor, await this.uuid(id), await this.uuid(input.commandId), {
        positionId: await this.uuid(input.positionId), expectedVersion: input.expectedVersion, quantity: input.quantity,
      });
      if (result.status === 'unavailable') throw new NotFoundException();
      if (result.status === 'conflict') throw new ConflictException();
    } catch (error) {
      if (error instanceof InvalidStock) throw new BadRequestException(error.message);
      throw error;
    }
  }

  @Post('undo')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('undoStock', 204, undefined, schemaRef('UndoStockInput'))
  async undo(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'commandId,movementId') throw new BadRequestException();
    const input = body as Record<string, unknown>;
    const result = await this.inventory.undo(actor, await this.uuid(id), await this.uuid(input.commandId), await this.uuid(input.movementId));
    if (result.status === 'unavailable') throw new NotFoundException();
    if (result.status === 'conflict') throw new ConflictException();
  }

  @Post('reconcile-missing')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('reconcileMissingStock', 204, undefined, schemaRef('ReconcileMissingInput'))
  async reconcileMissing(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'commandId,expectedVersion,freezerId,individualContainer,locationId,movementId,quantity') throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion)
      || input.expectedVersion < 1 || input.expectedVersion > 2147483647 || typeof input.individualContainer !== 'boolean') throw new BadRequestException();
    try {
      const result = await this.inventory.reconcileMissing(actor, await this.uuid(id), await this.uuid(input.commandId), {
        movementId: await this.uuid(input.movementId), expectedVersion: input.expectedVersion,
        freezerId: await this.uuid(input.freezerId), locationId: await this.uuid(input.locationId),
        quantity: input.quantity, individualContainer: input.individualContainer,
      });
      if (result.status === 'unavailable') throw new NotFoundException();
      if (result.status === 'conflict') throw new ConflictException();
    } catch (error) {
      if (error instanceof InvalidStock) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private scope(value: string) {
    const scope = equivalenceScopes.find((candidate) => value === candidate);
    if (!scope) throw new BadRequestException();
    return scope;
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
