import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Inject,
  Module, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { arraySchema, jsonOperation, objectSchema, textField } from '../../http/public-contract.js';
import { Assistant, AssistantBusy, AssistantUnavailable } from '../application/assistant.js';
import type { AssistantPort } from '../application/assistant.js';
import { PostgresAssistantConversations } from '../infrastructure/postgres-assistant-conversations.js';
import { PostgresAssistantMutations } from '../infrastructure/postgres-assistant-mutations.js';
import { PostgresAssistantRecovery } from '../infrastructure/postgres-assistant-recovery.js';
import { PostgresAssistantInventory } from '../infrastructure/postgres-assistant-inventory.js';

export interface AssistantFeatureOptions {
  pool: Pool;
  origin: string;
  resolveActor(headers: Request['headers']): Promise<string | null>;
  agent?: AssistantPort;
  resolveSession?: (headers: Request['headers']) => Promise<{ actor: string; sessionId: string } | null>;
}

const accessToken = Symbol('AssistantAccess');
const conversationsToken = Symbol('AssistantConversations');
const recoveryToken = Symbol('AssistantRecovery');
const recoveryIdentity = objectSchema({ conversationId: { type: 'string', format: 'uuid' }, requestId: { type: 'string', format: 'uuid' } });

@Controller('api/households/:householdId/assistant')
class AssistantController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(
    private readonly assistant: Assistant,
    @Inject(accessToken) private readonly access: AssistantFeatureOptions,
    @Inject(conversationsToken) private readonly conversations: PostgresAssistantConversations,
    @Inject(recoveryToken) private readonly recovery: PostgresAssistantRecovery,
  ) {}

  @Get('messages')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('getAssistantConversation', 200, arraySchema(objectSchema({
    role: { type: 'string', enum: ['user', 'assistant'] }, text: textField,
  })))
  async history(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.requireActor(request);
    const householdId = await this.parseHouseholdId(id);
    const messages = await this.conversations.list(actor, householdId);
    if (messages === null) throw new NotFoundException();
    return messages;
  }

  @Delete('messages')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('deleteAssistantConversation', 204)
  async delete(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.requireMutationActor(request);
    const householdId = await this.parseHouseholdId(id);
    if (!await this.conversations.delete(actor, householdId)) throw new NotFoundException();
  }

  @Delete('conversations/:conversationId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('deleteAssistantConversationGeneration', 204)
  async deleteGeneration(@Req() request: Request, @Param('householdId') id: string,
    @Param('conversationId') conversationId: string) {
    const actor = await this.requireMutationActor(request);
    const householdId = await this.parseHouseholdId(id);
    const sessionId = await this.requireSession(request, actor);
    if (!await this.recovery.deleteGeneration(actor, householdId, sessionId, await this.parseHouseholdId(conversationId))) {
      throw new NotFoundException();
    }
  }

  @Post('conversation')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('initializeAssistantConversation', 200, objectSchema({ conversationId: { type: 'string', format: 'uuid' } }))
  async initialize(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.requireMutationActor(request);
    const householdId = await this.parseHouseholdId(id);
    const sessionId = await this.requireSession(request, actor);
    const conversationId = await this.recovery.generation(actor, householdId, sessionId);
    if (!conversationId) throw new NotFoundException();
    return { conversationId };
  }

  @Get('requests/:requestId')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('getAssistantRequest', 200, objectSchema({
    status: { type: 'string', enum: ['unknown', 'pending', 'received', 'completed'] }, answer: textField,
  }, ['status']))
  async requestStatus(@Req() request: Request, @Param('householdId') id: string, @Param('requestId') requestId: string,
    @Query('conversationId') conversationId: string) {
    const actor = await this.requireActor(request);
    const householdId = await this.parseHouseholdId(id);
    const sessionId = await this.requireSession(request, actor);
    const status = await this.recovery.status({ actor, householdId, sessionId,
      conversationId: await this.parseHouseholdId(conversationId), requestId: await this.parseHouseholdId(requestId) });
    if (status.status === 'unavailable') throw new NotFoundException();
    return status;
  }

  @Post('requests/resume')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('resumeAssistantRequest', 200, objectSchema({ message: textField }), recoveryIdentity)
  async resume(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request);
    const householdId = await this.parseHouseholdId(id);
    const identity = await this.parseRecoveryIdentity(body);
    const sessionId = await this.requireSession(request, actor);
    try {
      const message = await this.assistant.resume(actor, householdId, sessionId, identity,
        async () => (await this.access.resolveSession?.(request.headers))?.sessionId === sessionId
          && (await this.access.resolveActor(request.headers)) === actor);
      return { message };
    } catch (error) {
      if (error instanceof AssistantUnavailable) throw new NotFoundException();
      if (error instanceof AssistantBusy) throw new ConflictException('An assistant run is already active or the request conflicts');
      throw new ServiceUnavailableException('Assistant is unavailable');
    }
  }

  @Post('messages')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('askAssistant', 200, objectSchema({ message: textField }), objectSchema({
    message: { ...textField, maxLength: 1000 }, conversationId: { type: 'string', format: 'uuid' }, requestId: { type: 'string', format: 'uuid' },
  }))
  async ask(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (request.get('origin') !== this.access.origin) throw new ForbiddenException();
    if (!this.access.agent) throw new ServiceUnavailableException('Assistant is unavailable');
    const householdId = await this.parseHouseholdId(id);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'conversationId,message,requestId' || typeof (body as { message?: unknown }).message !== 'string') {
      throw new BadRequestException();
    }
    try {
      const identity = await this.access.resolveSession?.(request.headers);
      if (!identity || identity.actor !== actor) throw new AssistantUnavailable();
      const recoveryIdentity = await this.parseRecoveryIdentity({ conversationId: (body as { conversationId?: unknown }).conversationId,
        requestId: (body as { requestId?: unknown }).requestId });
      const message = await this.assistant.ask(
        actor,
        householdId,
        (body as { message: string }).message,
        async () => {
          const current = await this.access.resolveSession?.(request.headers);
          return current?.actor === actor && current.sessionId === identity.sessionId
            && (await this.access.resolveActor(request.headers)) === actor;
        },
        identity.sessionId,
        recoveryIdentity,
      );
      return { message };
    } catch (error) {
      if (error instanceof TypeError) throw new BadRequestException();
      if (error instanceof AssistantUnavailable) throw new NotFoundException();
      if (error instanceof AssistantBusy) throw new ConflictException('An assistant run is already active');
      throw new ServiceUnavailableException('Assistant is unavailable');
    }
  }

  private async requireSession(request: Request, actor: string) {
    const identity = await this.access.resolveSession?.(request.headers);
    if (!identity || identity.actor !== actor) throw new NotFoundException();
    return identity.sessionId;
  }

  private async parseRecoveryIdentity(body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'conversationId,requestId') throw new BadRequestException();
    const value = body as { conversationId?: unknown; requestId?: unknown };
    if (typeof value.conversationId !== 'string' || typeof value.requestId !== 'string') throw new BadRequestException();
    return { conversationId: await this.parseHouseholdId(value.conversationId), requestId: await this.parseHouseholdId(value.requestId) };
  }

  private async requireActor(request: Request) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    return actor;
  }

  private async requireMutationActor(request: Request) {
    const actor = await this.requireActor(request);
    if (request.get('origin') !== this.access.origin) throw new ForbiddenException();
    return actor;
  }

  private async parseHouseholdId(id: string) {
    const householdId = await this.parseUuid.transform(id, { type: 'param' });
    if (typeof householdId !== 'string') throw new BadRequestException();
    return householdId;
  }
}

@Module({})
export class AssistantModule {
  static register(options: AssistantFeatureOptions): DynamicModule {
    const conversations = new PostgresAssistantConversations(options.pool);
    const recovery = new PostgresAssistantRecovery(options.pool);
    return { module: AssistantModule, controllers: [AssistantController], providers: [
      { provide: Assistant, useValue: new Assistant(
        options.agent ?? { async consult() { throw new Error('Assistant is unavailable'); } },
        new PostgresAssistantInventory(options.pool), conversations, undefined,
        new PostgresAssistantMutations(options.pool), recovery,
      ) },
      { provide: accessToken, useValue: options },
      { provide: conversationsToken, useValue: conversations },
      { provide: recoveryToken, useValue: recovery },
    ] };
  }
}
