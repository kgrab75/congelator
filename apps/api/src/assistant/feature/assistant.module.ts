import { BadRequestException, Body, Controller, ForbiddenException, Header, Inject, Module, NotFoundException,
  Param, ParseUUIDPipe, Post, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { jsonOperation, objectSchema, textField } from '../../http/public-contract.js';
import { Assistant, AssistantUnavailable } from '../application/assistant.js';
import type { AssistantPort } from '../application/assistant.js';
import { PostgresAssistantInventory } from '../infrastructure/postgres-assistant-inventory.js';

export interface AssistantFeatureOptions {
  pool: Pool;
  origin: string;
  resolveActor(headers: Request['headers']): Promise<string | null>;
  agent?: AssistantPort;
}

const accessToken = Symbol('AssistantAccess');

@Controller('api/households/:householdId/assistant')
class AssistantController {
  private readonly parseUuid = new ParseUUIDPipe();
  constructor(private readonly assistant: Assistant, @Inject(accessToken) private readonly access: AssistantFeatureOptions) {}

  @Post('messages')
  @Header('Cache-Control', 'no-store')
  @jsonOperation('askAssistant', 200, objectSchema({ message: textField }), objectSchema({ message: { ...textField, maxLength: 1000 } }))
  async ask(@Req() request: Request, @Param('householdId') id: string, @Body() body: unknown) {
    const actor = await this.access.resolveActor(request.headers);
    if (!actor) throw new UnauthorizedException();
    if (request.get('origin') !== this.access.origin) throw new ForbiddenException();
    if (!this.access.agent) throw new ServiceUnavailableException('Assistant is unavailable');
    const householdId = await this.parseUuid.transform(id, { type: 'param' });
    if (typeof householdId !== 'string') throw new BadRequestException();
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 1 || typeof (body as { message?: unknown }).message !== 'string') {
      throw new BadRequestException();
    }
    try {
      const message = await this.assistant.ask(actor, householdId, (body as { message: string }).message);
      return { message };
    } catch (error) {
      if (error instanceof TypeError) throw new BadRequestException();
      if (error instanceof AssistantUnavailable) throw new NotFoundException();
      throw new ServiceUnavailableException('Assistant is unavailable');
    }
  }
}

@Module({})
export class AssistantModule {
  static register(options: AssistantFeatureOptions): DynamicModule {
    return { module: AssistantModule, controllers: [AssistantController], providers: [
      { provide: Assistant, useValue: new Assistant(options.agent ?? { async consult() { throw new Error('Assistant is unavailable'); } },
        new PostgresAssistantInventory(options.pool)) },
      { provide: accessToken, useValue: options },
    ] };
  }
}
