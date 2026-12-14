import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, Inject,
  HttpException, Module, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res,
  ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { arraySchema, jsonOperation, objectSchema, textField } from '../../http/public-contract.js';
import { Assistant, AssistantBusy, AssistantUnavailable, assistantFailureMessage } from '../application/assistant.js';
import type { AssistantFailureObservation, AssistantPort } from '../application/assistant.js';
import { manualStockGuidance, quotaConfigurationUnavailable } from '../application/request-guidance.js';
import { PostgresAssistantConversations } from '../infrastructure/postgres-assistant-conversations.js';
import { PostgresAssistantMutations } from '../infrastructure/postgres-assistant-mutations.js';
import { PostgresAssistantRecovery } from '../infrastructure/postgres-assistant-recovery.js';
import type { PostgresAssistantQuota } from '../infrastructure/postgres-assistant-quota.js';
import type { MeteredModelSettings } from '../infrastructure/metered-model.js';
import { PostgresAssistantInventory } from '../infrastructure/postgres-assistant-inventory.js';
import { runIdentitySchema, runInputSchema, runStartedSchema, runStatusSchema, uuidField } from './assistant-run-contract.js';

export interface AssistantFeatureOptions {
  pool: Pool;
  origin: string;
  resolveActor(headers: Request['headers']): Promise<string | null>;
  agent?: AssistantPort;
  quota?: PostgresAssistantQuota;
  quotaSettings?: MeteredModelSettings;
  observeFailure?: (event: AssistantFailureObservation) => void;
  resolveSession?: (headers: Request['headers']) => Promise<{ actor: string; sessionId: string } | null>;
}

const accessToken = Symbol('AssistantAccess');
const conversationsToken = Symbol('AssistantConversations');
const recoveryToken = Symbol('AssistantRecovery');
const recoveryIdentity = objectSchema({ conversationId: { type: 'string', format: 'uuid' }, requestId: { type: 'string', format: 'uuid' } });

@Controller('api/households/:householdId/assistant')
class AssistantController {
  private readonly parseUuid = new ParseUUIDPipe();
  private readonly streamConnections = new Map<string, number>();
  private totalStreamConnections = 0;
  constructor(
    private readonly assistant: Assistant,
    @Inject(accessToken) private readonly access: AssistantFeatureOptions,
    @Inject(conversationsToken) private readonly conversations: PostgresAssistantConversations,
    @Inject(recoveryToken) private readonly recovery: PostgresAssistantRecovery,
  ) {}

  @Get('quota')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('getAssistantQuota', 200, objectSchema({
    dailyInteractions: { type: 'integer', minimum: 0 }, dailyLimit: { type: 'integer', minimum: 1 },
    monthlyCostMicros: { type: 'integer', minimum: 0 }, monthlyLimitMicros: { type: 'integer', minimum: 1 },
  }))
  async quota(@Req() request: Request, @Param('householdId') id: string) {
    const actor = await this.requireActor(request);
    const householdId = await this.parseHouseholdId(id);
    const sessionId = await this.requireSession(request, actor);
    if (!await new PostgresAssistantInventory(this.access.pool).authorize(actor, householdId)) throw new NotFoundException();
    if (!this.access.quota || !this.access.quotaSettings) throw new ServiceUnavailableException(quotaConfigurationUnavailable);
    const usage = await this.access.quota.readUserUsage(actor, sessionId);
    if (!usage) throw new NotFoundException();
    return { ...usage, dailyLimit: this.access.quotaSettings.limits.dailyInteractions,
      monthlyLimitMicros: this.access.quotaSettings.limits.userMonthlyBudgetMicros };
  }

  @Get('messages')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('getAssistantConversation', 200, arraySchema(objectSchema({
    role: { type: 'string', enum: ['user', 'assistant'] }, text: textField, requestId: uuidField,
  }, ['role', 'text'])))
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
    status: { type: 'string', enum: ['unknown', 'pending', 'received', 'completed', 'session_replaced'] }, answer: textField,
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

  @Post('requests/discard')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('discardAssistantRecovery', 204, undefined, recoveryIdentity)
  async discardRecovery(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request);
    const householdId = await this.parseHouseholdId(id);
    const sessionId = await this.requireSession(request, actor);
    const identity = await this.parseRecoveryIdentity(body);
    if (!await this.recovery.discard({ actor, householdId, sessionId, ...identity })) throw new NotFoundException();
  }

  @Post('runs')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('startAssistantRun', 202, runStartedSchema, runInputSchema)
  async startRun(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request);
    if (!this.access.agent) throw new ServiceUnavailableException(`L’assistant est indisponible. ${manualStockGuidance}`);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'conversationId,message,requestId') {
      throw new BadRequestException();
    }
    const { conversationId, requestId, message } = body as { conversationId?: unknown; requestId?: unknown; message?: unknown };
    return this.beginRun(request, actor, id, { conversationId, requestId }, message);
  }

  @Get('runs/:runId')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'conversationId', required: true, schema: uuidField })
  @jsonOperation('getAssistantRun', 200, runStatusSchema)
  async getRun(@Req() request: Request, @Param('householdId') id: string, @Param('runId') runId: string,
    @Query('conversationId') conversationId: string) {
    const scope = await this.streamScope(request, id, runId, conversationId);
    const snapshot = await this.recovery.readStream(scope);
    if (!snapshot) throw new NotFoundException();
    return snapshot;
  }

  @Get('runs/:runId/events')
  @ApiQuery({ name: 'conversationId', required: true, schema: uuidField })
  @ApiOperation({ operationId: 'streamAssistantRun', tags: ['Congelator UI'], description:
    'SSE replays from sequence 1. Each data field contains an AssistantRunEvent. The sequence is the SSE id.' })
  @ApiResponse({ status: 200, description: 'Ordered SSE frames', content: { 'text/event-stream': { schema: textField } } })
  @ApiResponse({ status: 401, description: 'No verified authentication' })
  @ApiResponse({ status: 403, description: 'Cross-origin access denied' })
  @ApiResponse({ status: 404, description: 'Run unavailable to this session or household' })
  @ApiResponse({ status: 429, description: 'Concurrent stream limit reached' })
  async streamRun(@Req() request: Request, @Res() response: Response, @Param('householdId') id: string,
    @Param('runId') runId: string, @Query('conversationId') conversationId: string) {
    const scope = await this.streamScope(request, id, runId, conversationId);
    const connections = this.streamConnections.get(scope.actor) ?? 0;
    if (connections >= 2 || this.totalStreamConnections >= 32) throw new HttpException('Too many assistant streams', 429);
    this.streamConnections.set(scope.actor, connections + 1);
    this.totalStreamConnections += 1;
    const closed = new AbortController();
    const close = () => closed.abort();
    response.once('close', close);
    const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(125_000)]);
    try {
      let snapshot = await this.recovery.readStream(scope);
      if (!snapshot) throw new NotFoundException();
      if (response.destroyed) return;
      response.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      let sent = 0;
      let heartbeat = performance.now();
      const write = (frame: string) => {
        signal.throwIfAborted();
        heartbeat = performance.now();
        return response.write(frame);
      };
      const refreshAfterBackpressure = async () => {
        do {
          const poll = AbortSignal.timeout(250);
          try {
            await once(response, 'drain', { signal: AbortSignal.any([signal, poll]) });
          } catch (error) {
            if (signal.aborted || !poll.aborted) throw error;
          }
          const authorized = await this.recovery.readStream(scope);
          if (!authorized) {
            response.destroy();
            return null;
          }
          if (!response.writableNeedDrain) return authorized;
        } while (!signal.aborted);
        return null;
      };
      delivery: while (snapshot && !signal.aborted) {
        for (const event of snapshot.events.slice(sent)) {
          sent = event.sequence;
          if (!write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) {
            snapshot = await refreshAfterBackpressure();
            continue delivery;
          }
        }
        if (snapshot.status !== 'running') break;
        if (performance.now() - heartbeat >= 10_000 && !write(': heartbeat\n\n')) {
          snapshot = await refreshAfterBackpressure();
          continue;
        }
        await delay(250, undefined, { signal });
        snapshot = await this.recovery.readStream(scope);
      }
    } catch (error) {
      if (!response.headersSent && !response.destroyed) throw error;
      if (response.writableNeedDrain) response.destroy();
      // The persisted run status remains available after transport errors.
    } finally {
      response.off('close', close);
      const remaining = (this.streamConnections.get(scope.actor) ?? 1) - 1;
      if (remaining === 0) this.streamConnections.delete(scope.actor);
      else this.streamConnections.set(scope.actor, remaining);
      this.totalStreamConnections -= 1;
      if (response.headersSent && !response.destroyed) response.end();
    }
  }

  @Post('actions/:actionId/confirm')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('confirmAssistantAction', 202, runStartedSchema, runIdentitySchema)
  async confirmAction(@Req() request: Request, @Param('householdId') id: string, @Param('actionId') actionId: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request);
    return this.beginRun(request, actor, id, body, `confirme ${await this.parseHouseholdId(actionId)}`);
  }

  @Post('actions/:actionId/cancel')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('cancelAssistantAction', 202, runStartedSchema, runIdentitySchema)
  async cancelAction(@Req() request: Request, @Param('householdId') id: string, @Param('actionId') actionId: string, @Body() body: unknown) {
    const actor = await this.requireMutationActor(request);
    return this.beginRun(request, actor, id, body, `annule action ${await this.parseHouseholdId(actionId)}`);
  }

  private async beginRun(request: Request, actor: string, id: string, body: unknown, message: unknown) {
    const householdId = await this.parseHouseholdId(id);
    const identity = await this.parseRecoveryIdentity(body);
    const sessionId = await this.requireSession(request, actor);
    try {
      const runId = await this.assistant.startRun(actor, householdId, sessionId, identity, message, async () => {
        const current = await this.access.resolveSession?.(request.headers);
        return current?.sessionId === sessionId && current.actor === actor;
      });
      return { runId };
    } catch (error) {
      if (error instanceof TypeError) throw new BadRequestException();
      if (error instanceof AssistantUnavailable) throw new NotFoundException();
      if (error instanceof AssistantBusy) throw new ConflictException(assistantFailureMessage(error));
      throw new ServiceUnavailableException(assistantFailureMessage(error));
    }
  }

  private async streamScope(request: Request, id: string, runId: string, conversationId: string) {
    const actor = await this.requireActor(request);
    const origin = request.get('origin');
    const site = request.get('sec-fetch-site');
    if ((origin !== undefined && origin !== this.access.origin)
      || (site !== undefined && site !== 'same-origin' && site !== 'none')) throw new ForbiddenException();
    return {
      actor, householdId: await this.parseHouseholdId(id), sessionId: await this.requireSession(request, actor),
      conversationId: await this.parseHouseholdId(conversationId), requestId: await this.parseHouseholdId(runId),
    };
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
      if (error instanceof AssistantBusy) throw new ConflictException(assistantFailureMessage(error));
      throw new ServiceUnavailableException(assistantFailureMessage(error));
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
    if (!this.access.agent) throw new ServiceUnavailableException(`L’assistant est indisponible. ${manualStockGuidance}`);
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
      if (error instanceof AssistantBusy) throw new ConflictException(assistantFailureMessage(error));
      throw new ServiceUnavailableException(assistantFailureMessage(error));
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
        new PostgresAssistantMutations(options.pool), recovery, recovery,
        Math.min(options.quotaSettings?.timeoutMs ?? 60_000, 60_000),
        options.observeFailure,
      ) },
      { provide: accessToken, useValue: options },
      { provide: conversationsToken, useValue: conversations },
      { provide: recoveryToken, useValue: recovery },
    ] };
  }
}
