import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, Inject, Module, NotFoundException,
  Param, ParseUUIDPipe, Patch, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import { arraySchema, jsonOperation, objectSchema, textField } from '../../http/public-contract.js';
import type { AssistantFeatureOptions } from '../../assistant/feature/assistant.module.js';
import { validatePreference } from '../domain/preference.js';
import { Preferences } from '../application/preferences.js';
import { PostgresPreferences } from '../infrastructure/postgres-preferences.js';

const optionsToken = Symbol('PreferencesAccess');
const uuid = { type: 'string', format: 'uuid' } as const;
const scope = { type: 'string' as const, enum: ['PERSONAL', 'HOUSEHOLD'] };
const preference = objectSchema({ id: uuid, scope, kind: { type: 'string', enum: ['HABIT'] },
  value: textField, provenance: { type: 'string', enum: ['DECLARED', 'INFERRED'] } });
const proposal = objectSchema({ scope, value: textField, conversationId: uuid });

@Controller('api/households/:householdId/preferences')
class PreferencesController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(private readonly store: PostgresPreferences, @Inject(optionsToken) private readonly options: AssistantFeatureOptions) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @jsonOperation('listPreferences', 200, arraySchema(preference))
  async list(@Req() request: Request, @Param('householdId') id: string) {
    const { actor, sessionId } = await this.identity(request);
    const result = await this.store.list(actor, await this.uuid(id), sessionId);
    if (!result) throw new NotFoundException();
    return result;
  }

  @Post('proposals')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('proposePreference', 201, objectSchema({ id: uuid }), proposal)
  async propose(@Req() request: Request, @Param('householdId') id: string, @Body() input: unknown) {
    const { actor, sessionId } = await this.identity(request, true);
    const body = this.fields(input, ['scope', 'value', 'conversationId']);
    if (typeof body.conversationId !== 'string') throw new BadRequestException();
    let proposalId;
    try { proposalId = await new Preferences(this.store).propose(actor, await this.uuid(id), sessionId, await this.uuid(body.conversationId),
      { scope: body.scope, value: body.value, kind: 'HABIT', provenance: 'DECLARED' }); }
    catch (error) { if (error instanceof TypeError) throw new BadRequestException(); throw error; }
    if (!proposalId) throw new NotFoundException();
    return { id: proposalId };
  }

  @Post('proposals/:proposalId/decision')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('decidePreference', 200, objectSchema({ status: { type: 'string', enum: ['CONFIRMED', 'REJECTED', 'EXPIRED'] } }),
    objectSchema({ accepted: { type: 'boolean' }, conversationId: uuid }))
  async decide(@Req() request: Request, @Param() ids: { householdId: string; proposalId: string }, @Body() input: unknown) {
    const { actor, sessionId } = await this.identity(request, true);
    const body = this.fields(input, ['accepted', 'conversationId']);
    if (typeof body.accepted !== 'boolean' || typeof body.conversationId !== 'string') throw new BadRequestException();
    const status = await new Preferences(this.store).decide(actor, await this.uuid(ids.householdId), sessionId,
      await this.uuid(body.conversationId), await this.uuid(ids.proposalId), body.accepted);
    if (status === 'UNAVAILABLE') throw new NotFoundException();
    return { status };
  }

  @Patch(':preferenceId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('updatePreference', 200, preference, objectSchema({ value: textField }))
  async update(@Req() request: Request, @Param() ids: { householdId: string; preferenceId: string }, @Body() input: unknown) {
    const { actor, sessionId } = await this.identity(request, true);
    const body = this.fields(input, ['value']);
    let value;
    try { value = validatePreference({ scope: 'PERSONAL', kind: 'HABIT', value: body.value, provenance: 'DECLARED' }).value; }
    catch { throw new BadRequestException(); }
    const result = await this.store.update(actor, await this.uuid(ids.householdId), sessionId, await this.uuid(ids.preferenceId), value);
    if (!result) throw new NotFoundException();
    return result;
  }

  @Delete(':preferenceId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('deletePreference', 204)
  async delete(@Req() request: Request, @Param() ids: { householdId: string; preferenceId: string }) {
    const { actor, sessionId } = await this.identity(request, true);
    if (!await this.store.delete(actor, await this.uuid(ids.householdId), sessionId, await this.uuid(ids.preferenceId))) throw new NotFoundException();
  }

  private async identity(request: Request, mutation = false) {
    const actor = await this.options.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (mutation && request.get('origin') !== this.options.origin) throw new ForbiddenException();
    const session = await this.options.resolveSession?.(request.headers);
    if (!session || session.actor !== actor) throw new UnauthorizedException();
    return session;
  }
  private fields(input: unknown, keys: string[]) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join(',') !== [...keys].sort().join(',')) {
      throw new BadRequestException();
    }
    return input as Record<string, unknown>;
  }
  private async uuid(value: string): Promise<string> {
    const parsed = await this.parseUuid.transform(value, { type: 'param' });
    if (!parsed) throw new BadRequestException();
    return parsed;
  }
}

@Module({})
export class PreferencesModule {
  static register(options: AssistantFeatureOptions): DynamicModule {
    return { module: PreferencesModule, controllers: [PreferencesController], providers: [
      { provide: PostgresPreferences, useValue: new PostgresPreferences(options.pool) },
      { provide: optionsToken, useValue: options },
    ] };
  }
}
