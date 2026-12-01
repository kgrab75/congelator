import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { Tracer } from '@opentelemetry/api';
import type { RequestHandler } from 'express';
import pino from 'pino';
import type { DestinationStream, Logger } from 'pino';

const standardMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export interface HttpObservability {
  logger?: Logger;
  tracer?: Tracer;
  shutdown?(): Promise<void>;
}

export function operationalLogger(destination?: DestinationStream) {
  return pino({
    base: { service: 'congelator' },
    redact: {
      paths: [
        'authorization', 'cookie', 'password', 'token', 'secret', 'err',
        'req.headers', 'req.body', 'req.url', 'res.headers', 'res.body',
      ],
      remove: true,
    },
  }, destination);
}

export function observeRequests({ logger, tracer }: HttpObservability): RequestHandler {
  return (request, response, next) => {
    const requestId = randomUUID();
    const method = standardMethods.has(request.method) ? request.method : 'OTHER';
    const started = performance.now();
    const span = tracer?.startSpan(method, { kind: SpanKind.SERVER });
    response.setHeader('X-Request-Id', requestId);

    let recorded = false;
    function report(finished: boolean) {
      if (recorded) return;
      recorded = true;
      // Express supplies the registered route template. Unmatched URLs are never recorded.
      const route = typeof request.route?.path === 'string' ? request.route.path : undefined;
      const status = finished || response.headersSent ? response.statusCode : undefined;
      const failed = !finished || (status !== undefined && status >= 500);
      const traceId = span?.spanContext().traceId;
      span?.updateName(route ? `${method} ${route}` : method);
      span?.setAttribute('http.request.method', method);
      span?.setAttribute('congelator.request_id', requestId);
      if (route) span?.setAttribute('http.route', route);
      if (status !== undefined) span?.setAttribute('http.response.status_code', status);
      if (failed) span?.setStatus({ code: SpanStatusCode.ERROR });
      span?.end();

      const fields = {
        event: 'http.request', requestId, traceId, method, route: route ?? 'unmatched',
        status, durationMs: Math.round(performance.now() - started), outcome: finished ? 'finished' : 'closed',
      };
      if (failed) logger?.warn(fields);
      else logger?.info(fields);
    }
    response.once('finish', () => report(true));
    response.once('close', () => report(false));
    next();
  };
}
