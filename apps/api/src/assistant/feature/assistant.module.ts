import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Inject,
  Module, NotFoundException, Param, ParseUUIDPipe, Post, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { arraySchema, jsonOperation, objectSchema, textField } from '../../http/public-contract.js';
import { Assistant, AssistantBusy, AssistantUnavailable } from '../application/assistant.js';
import type { AssistantPort } from '../application/assistant.js';
import { PostgresAssistantConversations } from '../infrastructure/postgres-assistant-conversations.js';
import { PostgresAssistantMutations } from '../infrastructure/postgres-assistant-mutations.js';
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

@Controller('api/households/:householdId/assistant')
class AssistantController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(
    private readonly assistant: Assistant,
    @Inject(accessToken) private readonly access: AssistantFeatureOptions,
    @Inject(conversationsToken) private readonly conversations: PostgresAssistantConversations,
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

  @Post('messages')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('askAssistant', 200, objectSchema({ message: textField }), objectSchema({ message: { ...textField, maxLength: 1000 } }))
  async ask(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (request.get('origin') !== this.access.origin) throw new ForbiddenException();
    if (!this.access.agent) throw new ServiceUnavailableException('Assistant is unavailable');
    const householdId = await this.parseHouseholdId(id);
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || typeof (body as { message?: unknown }).message !== 'string') {
      throw new BadRequestException();
    }
    try {
      const identity = await this.access.resolveSession?.(request.headers);
      if (!identity || identity.actor !== actor) throw new AssistantUnavailable();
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
      );
      return { message };
    } catch (error) {
      if (error instanceof TypeError) throw new BadRequestException();
      if (error instanceof AssistantUnavailable) throw new NotFoundException();
      if (error instanceof AssistantBusy) throw new ConflictException('An assistant run is already active');
      throw new ServiceUnavailableException('Assistant is unavailable');
    }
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
    return { module: AssistantModule, controllers: [AssistantController], providers: [
      { provide: Assistant, useValue: new Assistant(
        options.agent ?? { async consult() { throw new Error('Assistant is unavailable'); } },
        new PostgresAssistantInventory(options.pool), conversations, undefined,
        new PostgresAssistantMutations(options.pool),
      ) },
      { provide: accessToken, useValue: options },
      { provide: conversationsToken, useValue: conversations },
    ] };
  }
}
