import 'reflect-metadata';
import {
  Controller, ForbiddenException, Get, Module, Param, ParseUUIDPipe, Req, UnauthorizedException,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import {
  ApiCookieAuth, ApiForbiddenResponse, ApiOkResponse, ApiProperty, ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { betterAuth } from 'better-auth';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import type { Express, Request } from 'express';
import type { Pool } from 'pg';
import { inTenantTransaction } from './tenant-transaction.js';

export function authOptions(database: Pool, origin: string, secret: string) {
  return {
    baseURL: origin,
    database,
    secret,
    telemetry: { enabled: false },
    trustedOrigins: [origin],
    // Better Auth skips origin checks by default in its test environment.
    advanced: { useSecureCookies: true, disableOriginCheck: false },
    emailAndPassword: { enabled: true },
    account: { accountLinking: { enabled: false } },
  };
}

export function createAuth(database: Pool, origin: string, secret: string) {
  return betterAuth(authOptions(database, origin, secret));
}

type Auth = ReturnType<typeof createAuth>;

class ProbeResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  householdId!: string;

  @ApiProperty({ type: [String] })
  notes!: string[];
}

class TenantProbe {
  constructor(
    private readonly auth: Auth,
    private readonly pool: Pool,
    private readonly households: ReadonlyMap<string, string>,
  ) {}

  async read(headers: Headers, householdId: string): Promise<ProbeResponse> {
    const session = await this.auth.api.getSession({ headers });
    if (!session) throw new UnauthorizedException();
    if (this.households.get(session.user.id) !== householdId) throw new ForbiddenException();

    return await inTenantTransaction(this.pool, householdId, async (client) => {
      const result = await client.query<{ note: string }>(
        'SELECT note FROM app.tenant_probe ORDER BY id',
      );
      return { householdId, notes: result.rows.map(({ note }) => note) };
    });
  }
}

@Controller('api/tenant-probe')
class ProbeController {
  constructor(private readonly probe: TenantProbe) {}

  @Get(':householdId')
  @ApiCookieAuth('poc-session')
  @ApiOkResponse({ type: ProbeResponse })
  @ApiUnauthorizedResponse()
  @ApiForbiddenResponse()
  async read(
    @Req() request: Request,
    @Param('householdId', ParseUUIDPipe) householdId: string,
  ): Promise<ProbeResponse> {
    return this.probe.read(fromNodeHeaders(request.headers), householdId);
  }
}

@Module({})
class AuthPocModule {}

export async function createAuthPocApp(
  expressApp: Express,
  auth: Auth,
  pool: Pool,
  households: ReadonlyMap<string, string>,
) {
  // Better Auth needs the request stream before Nest installs its JSON parser.
  expressApp.all('/api/auth/{*path}', toNodeHandler(auth));
  return await NestFactory.create({
    module: AuthPocModule,
    controllers: [ProbeController],
    providers: [{ provide: TenantProbe, useValue: new TenantProbe(auth, pool, households) }],
  }, new ExpressAdapter(expressApp), { logger: false, abortOnError: false });
}
