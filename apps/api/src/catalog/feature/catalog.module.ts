import { BadRequestException, Body, Controller, ForbiddenException, Get, Header, Inject, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import { arraySchema, jsonOperation, schemaRef } from '../../http/public-contract.js';
import type { FreezerFeatureOptions } from '../../freezers/feature/freezers.module.js';
import { Catalog } from '../application/catalog.js';
import { InvalidProductInput } from '../domain/product.js';
import { PostgresCatalogStore } from '../infrastructure/postgres-catalog-store.js';
import { productInput } from './catalog-contract.js';

const accessToken = Symbol('CatalogAccess');
@Controller('api/households/:householdId/products')
class CatalogController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(private readonly catalog: Catalog, @Inject(accessToken) private readonly access: FreezerFeatureOptions) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listProducts', 200, arraySchema(schemaRef('Product')))
  async list(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.actor(request);
    const result = await this.catalog.list(actor, await this.uuid(id), '');
    if (!result) throw new NotFoundException();
    return result;
  }
  @Post()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('createProduct', 201, schemaRef('Product'), productInput)
  async create(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    try {
      const product = await this.catalog.create(actor, await this.uuid(id), this.name(body));
      if (!product) throw new NotFoundException();
      return product;
    } catch (error) { if (error instanceof InvalidProductInput) throw new BadRequestException(error.message); throw error; }
  }
  @Patch(':productId')
  @jsonOperation('renameProduct', 204, undefined, productInput)
  async rename(@Req() request: Request, @Param() ids: { householdId: string; productId: string }, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    try {
      if (!await this.catalog.rename(actor, await this.uuid(ids.householdId), await this.uuid(ids.productId), this.name(body))) throw new NotFoundException();
    } catch (error) { if (error instanceof InvalidProductInput) throw new BadRequestException(error.message); throw error; }
  }
  private name(body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'name')) throw new BadRequestException();
    return (body as { name?: unknown }).name;
  }
  private async uuid(value: string) {
    const id = await this.parseUuid.transform(value, { type: 'param' });
    if (!id) throw new BadRequestException();
    return id;
  }
  private async actor(request: Request, mutation = false) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (mutation && request.get('origin') !== this.access.origin) throw new ForbiddenException();
    return actor;
  }
}
@Module({})
export class CatalogModule {
  static register(options: FreezerFeatureOptions): DynamicModule {
    return { module: CatalogModule, controllers: [CatalogController], providers: [
      { provide: Catalog, useValue: new Catalog(new PostgresCatalogStore(options.pool)) },
      { provide: accessToken, useValue: options },
    ] };
  }
}
