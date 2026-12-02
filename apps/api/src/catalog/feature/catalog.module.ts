import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import type { Request } from 'express';
import { arraySchema, jsonOperation, schemaRef, textField } from '../../http/public-contract.js';
import type { FreezerFeatureOptions } from '../../freezers/feature/freezers.module.js';
import { Catalog } from '../application/catalog.js';
import { InvalidProductInput } from '../domain/product.js';
import { PostgresCatalogStore } from '../infrastructure/postgres-catalog-store.js';
import { globalLinkInput, productInput, productUpdate } from './catalog-contract.js';

const accessToken = Symbol('CatalogAccess');
const searchQuery = { name: 'q', required: false, schema: { ...textField, maxLength: 200 } };

@Controller('api/households/:householdId')
class CatalogController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(private readonly catalog: Catalog, @Inject(accessToken) private readonly access: FreezerFeatureOptions) {}
  @Get('products')
  @Header('Cache-Control', 'no-store')
  @ApiQuery(searchQuery)
  @jsonOperation('listProducts', 200, arraySchema(schemaRef('Product')))
  async list(@Req() request: Request, @Param('householdId') id: string, @Query('q') search: unknown) {
    const actor = await this.actor(request);
    try {
      const result = await this.catalog.list(actor, await this.uuid(id), search);
      if (!result) throw new NotFoundException();
      return result;
    } catch (error) { if (error instanceof InvalidProductInput) throw new BadRequestException(error.message); throw error; }
  }
  @Post('products')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('createProduct', 201, schemaRef('Product'), productInput)
  async create(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    try {
      const product = await this.catalog.create(actor, await this.uuid(id), this.fields(body, ['name']).name);
      if (!product) throw new NotFoundException();
      return product;
    } catch (error) { if (error instanceof InvalidProductInput) throw new BadRequestException(error.message); throw error; }
  }
  @Patch('products/:productId')
  @jsonOperation('renameProduct', 204, undefined, productUpdate)
  async rename(@Req() request: Request, @Param() ids: { householdId: string; productId: string }, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    try {
      const { name, aliases } = this.fields(body, ['name', 'aliases']);
      if (!await this.catalog.rename(actor, await this.uuid(ids.householdId), await this.uuid(ids.productId), name, aliases)) {
        throw new NotFoundException();
      }
    } catch (error) { if (error instanceof InvalidProductInput) throw new BadRequestException(error.message); throw error; }
  }

  @Get('global-products')
  @Header('Cache-Control', 'no-store')
  @ApiQuery(searchQuery)
  @jsonOperation('searchGlobalProducts', 200, arraySchema(schemaRef('GlobalProduct')))
  async searchGlobal(@Req() request: Request, @Param('householdId') id: string, @Query('q') search: unknown) {
    const actor = await this.actor(request);
    try {
      const result = await this.catalog.searchGlobal(actor, await this.uuid(id), search);
      if (!result) throw new NotFoundException();
      return result;
    } catch (error) { if (error instanceof InvalidProductInput) throw new BadRequestException(error.message); throw error; }
  }

  @Post('global-products/:globalProductId/link')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('linkGlobalProduct', 200, schemaRef('Product'), globalLinkInput)
  async linkGlobal(@Req() request: Request, @Param() ids: { householdId: string; globalProductId: string }, @Body() body: unknown) {
    const actor = await this.actor(request, true);
    const { productId } = this.fields(body, ['productId']);
    if (productId !== undefined && typeof productId !== 'string') throw new BadRequestException();
    const result = await this.catalog.linkGlobal(
      actor, await this.uuid(ids.householdId), await this.uuid(ids.globalProductId),
      productId === undefined ? undefined : await this.uuid(productId),
    );
    if (result.status === 'linked') return result.product;
    if (result.status === 'conflict') throw new ConflictException();
    throw new NotFoundException();
  }

  private fields(body: unknown, fields: string[]) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !fields.includes(key))) {
      throw new BadRequestException();
    }
    return body as Record<string, unknown>;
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
