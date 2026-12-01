import { getSharedConfigurationDefaults, OTLPExporterBase } from '@opentelemetry/otlp-exporter-base';
import { createOtlpHttpExportDelegate, httpAgentFactoryFromOptions } from '@opentelemetry/otlp-exporter-base/node-http';
import { JsonTraceSerializer, TraceExporterMetricsHelper } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

export function requestTracing(value: string | undefined) {
  if (value === undefined || value === '') return;
  const endpoint = URL.parse(value);
  const local = endpoint && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (!endpoint || (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:'))
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('CONGELATOR_OTLP_TRACES_URL must be an HTTPS or loopback HTTP URL without credentials, query, or fragment');
  }

  // The legacy exporter merges ambient OTLP headers independently of the explicit URL.
  const exporter = new OTLPExporterBase(createOtlpHttpExportDelegate({
    ...getSharedConfigurationDefaults(),
    url: endpoint.href,
    headers: async () => ({ 'Content-Type': 'application/json' }),
    agentFactory: httpAgentFactoryFromOptions({ keepAlive: true }),
    timeoutMillis: 2_000,
  }, JsonTraceSerializer, 'otlp_http_span_exporter', TraceExporterMetricsHelper, undefined));
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'congelator' }),
    spanProcessors: [new BatchSpanProcessor({ exporter, exportTimeoutMillis: 2_000 })],
  });
  return { tracer: provider.getTracer('congelator.api'), shutdown: () => provider.shutdown() };
}
