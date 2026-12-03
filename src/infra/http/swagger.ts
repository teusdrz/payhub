import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import type { OpenAPIV3 } from 'openapi-types';

type OpenApiDocument = ReturnType<typeof jsonSchemaTransformObject>;

function collectRefs(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, refs);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === '$ref' && typeof child === 'string') refs.add(child.split('/').pop() ?? child);
    else collectRefs(child, refs);
  }
}

function pruneUnusedSchemas(document: OpenApiDocument): OpenApiDocument {
  if (!('openapi' in document)) return document;
  const openapi = document as Partial<OpenAPIV3.Document>;
  const schemas = openapi.components?.schemas;
  if (!schemas) return document;

  const used = new Set<string>();
  collectRefs(openapi.paths, used);
  let pending = [...used];
  while (pending.length > 0) {
    const discovered = new Set<string>();
    for (const name of pending) collectRefs(schemas[name], discovered);
    pending = [...discovered].filter((name) => !used.has(name));
    for (const name of pending) used.add(name);
  }

  return {
    ...openapi,
    components: {
      ...openapi.components,
      schemas: Object.fromEntries(Object.entries(schemas).filter(([name]) => used.has(name))),
    },
  };
}

const DESCRIPTION = `
API de pagamentos (PIX e Boleto) integrada ao **Pagsmile** em ambiente sandbox.

**Autenticação**
1. Crie um merchant em \`POST /v1/admin/merchants\` usando o header \`X-Admin-Token\`.
2. Clique em **Authorize** e informe a \`apiKey\` retornada em **ApiKeyAuth**.

**Convenções**
- Valores monetários em **centavos** (inteiros).
- Operações de escrita exigem o header \`Idempotency-Key\`.
- Erros seguem o formato *Problem Details* (RFC 9457) com \`code\` estável e \`requestId\` para rastreio.
`.trim();

export async function registerSwagger(app: FastifyInstance, version: string): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: { title: 'PayHub API', version, description: DESCRIPTION },
      servers: [{ url: '/', description: 'Current host' }],
      tags: [
        { name: 'Payments', description: 'Create, query and synchronize payments' },
        { name: 'Refunds', description: 'Full and partial refunds' },
        { name: 'Webhooks', description: 'Notifications sent by Pagsmile' },
        { name: 'Admin', description: 'Merchant and credential management' },
        { name: 'Health', description: 'Liveness and readiness probes' },
      ],
      components: {
        securitySchemes: {
          ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
          AdminTokenAuth: { type: 'apiKey', in: 'header', name: 'X-Admin-Token' },
        },
      },
    },
    transform: jsonSchemaTransform,
    transformObject: (document) => pruneUnusedSchemas(jsonSchemaTransformObject(document)),
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    staticCSP: true,
    transformStaticCSP: (header) =>
      header.replace("style-src 'self' https:", "style-src 'self' https: 'unsafe-inline'"),
    uiConfig: {
      persistAuthorization: true,
      displayRequestDuration: true,
      docExpansion: 'list',
      tryItOutEnabled: true,
    },
  });
}
