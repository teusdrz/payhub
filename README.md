# PayHub API

API back-end de pagamentos para lojas e plataformas digitais. Cada **merchant** (loja) se autentica com uma API key e cria cobranças **PIX** ou **Boleto** para seus clientes. As cobranças são processadas pela **Pagsmile** em ambiente sandbox e acompanhadas até o estado final por webhooks assinados e por um processo de reconciliação automática.

O objetivo é demonstrar uma integração de pagamentos confiável: contratos claros, consistência dos dados, idempotência, segurança e tratamento explícito de cada tipo de falha do provedor.

## Sumário

- [Funcionalidades](#funcionalidades)
- [Tecnologias](#tecnologias)
- [Arquitetura](#arquitetura)
- [Integração Pagsmile e fluxo de pagamento](#integração-pagsmile-e-fluxo-de-pagamento)
- [Como executar](#como-executar)
- [Variáveis de ambiente](#variáveis-de-ambiente)
- [Swagger UI e como testar a API](#swagger-ui-e-como-testar-a-api)
- [Endpoints](#endpoints)
- [Erros](#erros)
- [Testes](#testes)
- [Segurança](#segurança)
- [API hospedada](#api-hospedada)
- [Limitações e próximos passos](#limitações-e-próximos-passos)

## Funcionalidades

- Criação de pagamentos **PIX** (QR Code copia e cola) e **Boleto** (código de barras e linha digitável).
- Consulta individual, listagem com **filtros** (status, método, referência externa, período) e **paginação por cursor**.
- **Histórico** (trilha de auditoria) de cada mudança de status, com a origem do evento (API, webhook ou reconciliação).
- **Estornos** totais e parciais.
- **Webhook** da Pagsmile com validação de assinatura HMAC-SHA256, proteção contra replay e idempotência.
- **Reconciliação automática** de pagamentos em aberto com backoff exponencial, segura para múltiplas instâncias.
- **Idempotência** em todas as operações de escrita via header `Idempotency-Key`.
- **Autenticação** por API key por merchant e **autorização** com isolamento total de dados entre merchants.
- Documentação **OpenAPI 3** com Swagger UI, exemplos de requisição e resposta e todos os códigos HTTP.
- Docker, Docker Compose, CI no GitHub Actions, logs estruturados e graceful shutdown.

## Tecnologias

| Camada         | Escolha                                    | Motivo                                                         |
| -------------- | ------------------------------------------ | -------------------------------------------------------------- |
| Runtime        | Node.js 22 + TypeScript (strict)           | Tipagem forte de ponta a ponta                                 |
| HTTP           | Fastify 5                                  | Performance, hooks por escopo, ecossistema maduro              |
| Validação      | Zod 4 + `fastify-type-provider-zod`        | Um único schema gera validação, tipos e documentação OpenAPI   |
| Banco          | PostgreSQL 16                              | Transações, locks de linha, `SKIP LOCKED`, constraints         |
| Acesso a dados | Drizzle ORM + migrations SQL versionadas   | SQL explícito e tipado, sem mágica                             |
| Documentação   | `@fastify/swagger` + `@fastify/swagger-ui` | Gerada a partir dos mesmos schemas que validam as requisições  |
| Segurança      | `@fastify/helmet`, `@fastify/rate-limit`   | Headers de segurança e limitação de taxa                       |
| Logs           | Pino (JSON)                                | Logs estruturados com `requestId` e redação de dados sensíveis |
| Testes         | Vitest + PGlite (Postgres em memória)      | Testes de integração reais sem dependências externas           |
| Qualidade      | ESLint (type-checked), Prettier, GitHub CI | Padronização e verificação automática                          |

## Arquitetura

Arquitetura em camadas com o provedor de pagamento isolado atrás de uma **porta** (`PaymentGateway`). O domínio não conhece a Pagsmile; trocar de provedor significa escrever um novo adaptador.

```mermaid
flowchart LR
  Client[Merchant / Swagger] -->|HTTP + X-API-Key| Routes
  Pagsmile[(Pagsmile)] -->|Webhook assinado| WebhookRoutes[Webhook routes]
  subgraph API
    Routes[HTTP routes + schemas Zod] --> Services
    WebhookRoutes --> Services
    Worker[Reconciliation worker] --> Services
    Services[Services: Payment, Refund, State, Webhook] --> Repos[Repositories]
    Services --> Port{{PaymentGateway}}
    Port --> Adapter[PagsmileGateway + HTTP client]
  end
  Repos --> DB[(PostgreSQL)]
  Adapter -->|/trade/pay, /trade/query, /trade/refund| Pagsmile
```

```
src/
├── app.ts                     # Montagem do Fastify (plugins, rotas, erros)
├── main.ts                    # Bootstrap, worker de reconciliação e graceful shutdown
├── container.ts               # Composition root (injeção de dependências)
├── config/                    # Variáveis de ambiente validadas (fail fast)
├── infra/
│   ├── database/              # Schema, cliente, migrations, helpers de erro
│   └── http/                  # Auth, Problem Details, error handler, Swagger
├── integrations/pagsmile/     # Adaptador: cliente HTTP, erros, status, assinatura
├── modules/
│   ├── payments/
│   │   ├── domain/            # Máquinas de estado e porta do gateway
│   │   ├── http/              # Rotas, schemas e presenters
│   │   ├── payment.service.ts
│   │   ├── payment-state.service.ts
│   │   ├── refund.service.ts
│   │   └── reconciliation.service.ts
│   ├── webhooks/              # Processamento de notificações da Pagsmile
│   ├── merchants/             # API keys e rotas administrativas
│   └── health/                # Liveness e readiness
└── shared/                    # Dinheiro, CPF/CNPJ, crypto, cursor, erros, logger
```

### Decisões técnicas

- **Valores em centavos (inteiros)** em toda a API e no banco. A conversão para o formato decimal da Pagsmile (`"49.90"`) é feita com aritmética inteira, sem ponto flutuante.
- **Máquina de estados explícita** (`domain/payment.ts`). Toda mudança de status, venha da API, do webhook ou da reconciliação, passa pelo `PaymentStateService`, que trava a linha (`SELECT ... FOR UPDATE`) dentro de uma transação, valida a transição e grava o evento de histórico atomicamente. Eventos fora de ordem (ex.: `PROCESSING` chegando depois de `SUCCESS`) são ignorados.
- **O pagamento é persistido antes de chamar o provedor.** Se o processo cair entre o insert e a resposta da Pagsmile, o pagamento já tem uma reconciliação agendada e é recuperado automaticamente.
- **O `out_trade_no` enviado à Pagsmile é derivado do id do pagamento.** Isso torna o reenvio seguro: se uma tentativa expirou mas a Pagsmile criou a cobrança, o retry recebe `duplicate-out_trade_no` e a API consulta o estado real em vez de duplicar a cobrança.
- **Idempotência por `(merchant, Idempotency-Key)`** com constraint única e fingerprint SHA-256 do payload. Requisições concorrentes com a mesma chave criam um único pagamento; a mesma chave com payload diferente retorna `422`.
- **Dados pessoais minimizados (LGPD).** O CPF/CNPJ é enviado à Pagsmile mas armazenado apenas mascarado (`***.982.247-**`). Dados do pagador recebidos no webhook não são persistidos.
- **Erros no formato Problem Details (RFC 9457)** com `code` estável para o cliente tratar programaticamente e `requestId` para correlacionar com os logs.

## Integração Pagsmile e fluxo de pagamento

Integração escolhida: **Pagsmile** (Payin API), ambiente sandbox `https://gateway-test.pagsmile.com`.

| Operação         | Endpoint Pagsmile    | Uso na API                                            |
| ---------------- | -------------------- | ----------------------------------------------------- |
| Criar cobrança   | `POST /trade/pay`    | `POST /v1/payments` (método `PIX` ou `Boleto`)        |
| Consultar status | `POST /trade/query`  | `POST /v1/payments/{id}/sync` e reconciliação         |
| Estornar         | `POST /trade/refund` | `POST /v1/payments/{id}/refunds`                      |
| Notificação      | `notify_url` (IPN)   | `POST /v1/webhooks/pagsmile` com `Pagsmile-Signature` |

Autenticação com a Pagsmile: `Authorization: Basic base64(app_id:security_key)`, com `app_id` e `timestamp` (`yyyy-MM-dd HH:mm:ss`) adicionados a cada requisição pelo cliente HTTP.

### Fluxo

```mermaid
sequenceDiagram
  participant M as Merchant
  participant A as PayHub API
  participant DB as PostgreSQL
  participant P as Pagsmile
  M->>A: POST /v1/payments (Idempotency-Key)
  A->>DB: insere pagamento PENDING + evento + reconciliação agendada
  A->>P: POST /trade/pay (out_trade_no = id)
  P-->>A: trade_no, trade_status=PROCESSING, qr_code / barcode
  A->>DB: PENDING → PROCESSING (instruções de pagamento)
  A-->>M: 201 Created (QR Code PIX ou linha digitável)
  Note over M,P: o cliente final paga o PIX ou o Boleto
  P->>A: POST /v1/webhooks/pagsmile (trade_status=SUCCESS, assinado)
  A->>A: valida HMAC, timestamp, app_id, deduplica
  A->>DB: PROCESSING → PAID + evento
  A-->>P: 200 {"result":"success"}
  loop se o webhook não chegar
    A->>P: POST /trade/query (reconciliação com backoff)
    A->>DB: aplica o status retornado
  end
```

### Estados do pagamento

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> PROCESSING
  PENDING --> FAILED
  PROCESSING --> PAID
  PROCESSING --> FAILED
  PROCESSING --> CANCELED
  PROCESSING --> EXPIRED
  EXPIRED --> PAID
  PAID --> PARTIALLY_REFUNDED
  PAID --> REFUNDED
  PARTIALLY_REFUNDED --> REFUNDED
  PAID --> DISPUTED
  DISPUTED --> CHARGED_BACK
  DISPUTED --> PAID
  CHARGED_BACK --> PAID
```

| Status Pagsmile                                | Status na API                                            |
| ---------------------------------------------- | -------------------------------------------------------- |
| `PROCESSING`, `RISK_CONTROLLING`, `AUTHORIZED` | `PROCESSING`                                             |
| `SUCCESS`                                      | `PAID`                                                   |
| `REFUSED`, `REFUSE_FAILED`                     | `FAILED`                                                 |
| `CANCEL` / `EXPIRED`                           | `CANCELED` / `EXPIRED`                                   |
| `REFUNDED`                                     | estorno `SUCCEEDED` → `PARTIALLY_REFUNDED` ou `REFUNDED` |
| `REFUND_REFUSED`, `REFUND_REVOKE`              | estorno `FAILED`                                         |
| `DISPUTE`, `CHARGEBACK`, `CHARGEBACK_REVERSED` | `DISPUTED`, `CHARGED_BACK`, `PAID`                       |

### Tratamento de erros da integração

Cada resposta da Pagsmile é classificada antes de qualquer decisão. A Pagsmile responde erros de negócio com HTTP 200 e um `code` no corpo, então o cliente sempre interpreta o corpo, não só o status HTTP.

| Situação                                                   | Classificação   | Comportamento                                                                    |
| ---------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------- |
| `10000`                                                    | sucesso         | Aplica o status retornado                                                        |
| `20000`, `bank-side-busy`, conexão recusada, HTTP 429/503  | `UNAVAILABLE`   | Retry com backoff; se persistir, pagamento `FAILED` (`GATEWAY_UNAVAILABLE`)      |
| Timeout, conexão interrompida, resposta ilegível, HTTP 5xx | `UNCERTAIN`     | Retry seguro (idempotente); se persistir, **202** `PENDING` e reconciliação      |
| `duplicate-out_trade_no`                                   | `DUPLICATE`     | Cobrança já existe: consulta `/trade/query` e segue com o estado real            |
| Credenciais, `app-not-match`, `invalid-signature`, `30000` | `CONFIGURATION` | `FAILED` com `GATEWAY_CONFIGURATION_ERROR` e log de erro (detalhe não é exposto) |
| Demais códigos (`30001`, `40002`, `70001`, `90001`...)     | `REJECTED`      | `FAILED` com o código do provedor (ex.: `30001:invalid-amount`)                  |

### Webhook

`POST /v1/webhooks/pagsmile` executa, nesta ordem:

1. Lê o **corpo bruto** e valida `Pagsmile-Signature` (`t=<unix>,v2=<hex>`), calculando HMAC-SHA256 do corpo com a chave secreta e comparando em tempo constante.
2. Rejeita timestamps fora da janela de tolerância (padrão 5 minutos) para impedir replay.
3. Valida o payload e o `app_id`.
4. Registra o evento com hash do corpo (constraint única): entregas repetidas são reconhecidas sem efeitos colaterais.
5. Confere moeda e valor antes de marcar como pago (divergência gera o evento `payment.amount_mismatch` e não liquida o pagamento).
6. Responde `{"result":"success"}`. Se o processamento falhar, responde 500 para que a Pagsmile reenvie.

### Reconciliação

Um worker consulta periodicamente os pagamentos `PENDING`/`PROCESSING` com reconciliação vencida, usando `FOR UPDATE SKIP LOCKED` (várias instâncias não processam o mesmo pagamento) e backoff exponencial por pagamento. Pagamentos que a Pagsmile nunca registrou são marcados como `FAILED` após o tempo configurado. Isso garante consistência mesmo quando o webhook não chega, por exemplo rodando localmente sem URL pública.

## Como executar

### Pré-requisitos

- Docker e Docker Compose, **ou** Node.js 22+ e PostgreSQL 16+.
- Credenciais sandbox da Pagsmile (`app_id` e `security_key`), obtidas no painel da Pagsmile.

### Opção 1: Docker Compose (recomendado)

```bash
cp .env.example .env
# preencha ADMIN_TOKEN (openssl rand -hex 32), PAGSMILE_APP_ID e PAGSMILE_SECURITY_KEY
docker compose up --build
```

O Compose sobe o PostgreSQL, executa as migrations em um serviço dedicado (`migrate`) e só então inicia a API em `http://localhost:3000`.

### Opção 2: Node.js local

```bash
npm ci
cp .env.example .env              # preencha as variáveis obrigatórias
docker compose up -d db           # ou use um PostgreSQL próprio e ajuste DATABASE_URL
npm run db:migrate
npm run dev
```

Build de produção: `npm run build && npm run db:migrate:prod && npm start`.

### Banco de dados

O schema é versionado em `drizzle/` (SQL gerado pelo Drizzle Kit) e aplicado com `npm run db:migrate`. Tabelas:

| Tabela           | Conteúdo                                                                    |
| ---------------- | --------------------------------------------------------------------------- |
| `merchants`      | Lojas e hash SHA-256 da API key                                             |
| `payments`       | Pagamentos, estado, dados do provedor, instruções PIX/Boleto, reconciliação |
| `refunds`        | Estornos e seus estados                                                     |
| `payment_events` | Histórico imutável de eventos e transições                                  |
| `webhook_events` | Notificações recebidas (deduplicação e auditoria)                           |

Para alterar o schema: edite `src/infra/database/schema.ts` e rode `npm run db:generate`.

### Recebendo webhooks localmente

A Pagsmile precisa de uma URL pública. Exponha a API com um túnel e configure `PUBLIC_BASE_URL`:

```bash
ngrok http 3000
# PUBLIC_BASE_URL=https://<seu-subdominio>.ngrok-free.app
```

Sem túnel, tudo continua funcionando: a reconciliação automática (ou `POST /v1/payments/{id}/sync`) consulta a Pagsmile e atualiza o status.

## Variáveis de ambiente

Todas são validadas na inicialização; a aplicação não sobe com configuração inválida. O arquivo `.env.example` contém todas, sem segredos.

| Variável                                       | Obrigatória | Padrão                              | Descrição                                            |
| ---------------------------------------------- | ----------- | ----------------------------------- | ---------------------------------------------------- |
| `PUBLIC_BASE_URL`                              | sim         |                                     | URL pública da API (monta o `notify_url` do webhook) |
| `DATABASE_URL`                                 | sim         |                                     | Conexão PostgreSQL                                   |
| `ADMIN_TOKEN`                                  | sim         |                                     | Token das rotas administrativas (mín. 32 caracteres) |
| `PAGSMILE_APP_ID`                              | sim         |                                     | App ID da Pagsmile                                   |
| `PAGSMILE_SECURITY_KEY`                        | sim         |                                     | Security key da Pagsmile                             |
| `PAGSMILE_WEBHOOK_SECRET`                      | não         | `PAGSMILE_SECURITY_KEY`             | Chave de validação da assinatura do webhook          |
| `PAGSMILE_BASE_URL`                            | não         | `https://gateway-test.pagsmile.com` | URL do gateway (sandbox)                             |
| `PAGSMILE_TIMEOUT_MS` / `PAGSMILE_MAX_RETRIES` | não         | `10000` / `2`                       | Timeout por tentativa e número de retries            |
| `PAGSMILE_TIMEZONE`                            | não         | `America/Sao_Paulo`                 | Fuso do campo `timestamp` enviado à Pagsmile         |
| `PAGSMILE_WEBHOOK_TOLERANCE_SECONDS`           | não         | `300`                               | Janela anti-replay do webhook                        |
| `PORT`, `HOST`, `LOG_LEVEL`, `TRUST_PROXY`     | não         | `3000`, `0.0.0.0`, `info`, `false`  | Servidor e logs                                      |
| `DATABASE_POOL_MAX`                            | não         | `10`                                | Tamanho do pool de conexões                          |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`      | não         | `120` / `60000`                     | Limite de requisições por API key (ou IP)            |
| `RECONCILER_*`                                 | não         | ver `.env.example`                  | Intervalo, lote, backoff e prazos da reconciliação   |

## Swagger UI e como testar a API

- **Swagger UI:** http://localhost:3000/docs
- **OpenAPI JSON:** http://localhost:3000/docs/json

Passo a passo no Swagger:

1. **Admin → `POST /v1/admin/merchants`**: clique em _Authorize_, preencha `AdminTokenAuth` com o `ADMIN_TOKEN` do `.env` e crie um merchant. Copie a `apiKey` retornada (ela é exibida uma única vez).
2. Clique em _Authorize_ novamente e preencha `ApiKeyAuth` com a `apiKey`.
3. **`POST /v1/payments`**: o corpo já vem com um exemplo PIX válido. Informe um `Idempotency-Key` e execute. A resposta traz o QR Code (`pix.qrCode`).
4. **`GET /v1/payments/{paymentId}`** e **`GET /v1/payments/{paymentId}/events`** para acompanhar o status e o histórico.
5. **`POST /v1/payments/{paymentId}/sync`** força a consulta do status na Pagsmile.
6. Com o pagamento `PAID`, **`POST /v1/payments/{paymentId}/refunds`** realiza estorno total (corpo vazio) ou parcial (`amount`).

Via cURL:

```bash
API=http://localhost:3000
ADMIN_TOKEN=<seu-admin-token>

API_KEY=$(curl -s -X POST $API/v1/admin/merchants \
  -H "X-Admin-Token: $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Loja Demo"}' | jq -r .apiKey)

curl -s -X POST $API/v1/payments \
  -H "X-API-Key: $API_KEY" -H 'Idempotency-Key: order-1001-attempt-1' \
  -H 'Content-Type: application/json' \
  -d '{
    "method": "PIX",
    "amount": 4990,
    "description": "Pedido #1001 - Curso online",
    "externalReference": "order-1001",
    "customer": { "name": "Maria Silva", "email": "maria@example.com", "document": "529.982.247-25" }
  }' | jq

curl -s "$API/v1/payments?status=PROCESSING,PAID&method=PIX&limit=10" -H "X-API-Key: $API_KEY" | jq
```

Exemplo de Boleto (valor mínimo no sandbox: R$ 20,00):

```json
{
  "method": "BOLETO",
  "amount": 15000,
  "description": "Assinatura anual",
  "customer": {
    "name": "Maria Silva",
    "email": "maria@example.com",
    "document": "11.222.333/0001-81"
  },
  "billingAddress": { "zipCode": "01310-100" }
}
```

## Endpoints

| Método | Rota                                       | Auth        | Descrição                                  | Sucesso   |
| ------ | ------------------------------------------ | ----------- | ------------------------------------------ | --------- |
| POST   | `/v1/admin/merchants`                      | Admin token | Cria merchant e emite API key              | 201       |
| POST   | `/v1/admin/merchants/{merchantId}/api-key` | Admin token | Rotaciona a API key                        | 200       |
| POST   | `/v1/payments`                             | API key     | Cria pagamento PIX ou Boleto (idempotente) | 201 / 202 |
| GET    | `/v1/payments`                             | API key     | Lista com filtros e paginação por cursor   | 200       |
| GET    | `/v1/payments/{paymentId}`                 | API key     | Detalhe do pagamento                       | 200       |
| POST   | `/v1/payments/{paymentId}/sync`            | API key     | Sincroniza status com a Pagsmile           | 200       |
| GET    | `/v1/payments/{paymentId}/events`          | API key     | Histórico de eventos                       | 200       |
| POST   | `/v1/payments/{paymentId}/refunds`         | API key     | Estorno total ou parcial (idempotente)     | 201       |
| GET    | `/v1/payments/{paymentId}/refunds`         | API key     | Lista estornos do pagamento                | 200       |
| POST   | `/v1/webhooks/pagsmile`                    | Assinatura  | Notificações da Pagsmile                   | 200       |
| GET    | `/health/live`, `/health/ready`            | —           | Liveness e readiness (verifica o banco)    | 200 / 503 |

`POST /v1/payments` retorna **201** quando a Pagsmile respondeu (status `PROCESSING` ou `FAILED`) e **202** quando o resultado ainda é incerto (`PENDING`, resolvido pela reconciliação). Respostas reaproveitadas por idempotência trazem o header `Idempotent-Replayed: true`.

## Erros

```json
{
  "type": "about:blank",
  "title": "Unprocessable Entity",
  "status": 422,
  "code": "REFUND_AMOUNT_EXCEEDS_BALANCE",
  "detail": "Refund amount exceeds the refundable balance of 3990 cents",
  "instance": "/v1/payments/0193a7c2-5d1e-7c3a-9b1f-2e4d6f8a0b1c/refunds",
  "requestId": "2f1d7c1e-8a5b-4bf0-9a59-3f0c2c9f6a10"
}
```

| HTTP | Códigos                                                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------------------------------- |
| 400  | `VALIDATION_ERROR` (com lista `errors[].path`), `MALFORMED_JSON`, `INVALID_CURSOR`, `INVALID_DATE_RANGE`, `APP_ID_MISMATCH` |
| 401  | `UNAUTHORIZED`, `INVALID_SIGNATURE`                                                                                         |
| 404  | `RESOURCE_NOT_FOUND`, `ROUTE_NOT_FOUND`                                                                                     |
| 409  | `PAYMENT_NOT_REFUNDABLE`, `REFUND_IN_PROGRESS`, `PAYMENT_NOT_FOUND_AT_GATEWAY`                                              |
| 413  | `PAYLOAD_TOO_LARGE`                                                                                                         |
| 422  | `IDEMPOTENCY_KEY_REUSED`, `REFUND_AMOUNT_EXCEEDS_BALANCE`                                                                   |
| 429  | `RATE_LIMITED`                                                                                                              |
| 502  | `GATEWAY_ERROR`                                                                                                             |

## Testes

```bash
npm test                # unitários + integração
npm run test:coverage   # relatório de cobertura em coverage/
npm run lint && npm run typecheck
```

Os testes não precisam de Docker nem de credenciais:

- **Banco real em memória** com PGlite (PostgreSQL compilado para WebAssembly), aplicando as mesmas migrations de produção.
- **Servidor fake da Pagsmile** (`test/support/fake-pagsmile.ts`) que implementa `/trade/pay`, `/trade/query` e `/trade/refund` conforme a documentação, permitindo simular rejeições, indisponibilidade, timeouts e respostas duplicadas. Assim os testes exercitam o adaptador HTTP real, não um mock da interface.

Cenários cobertos incluem: criação PIX/Boleto e payload enviado à Pagsmile, idempotência (replay, conflito, concorrência, escopo por merchant), validações, isolamento entre merchants, rotação de API key, rejeição do provedor, erros de credencial, retries, recuperação de cobrança criada em tentativa expirada, resultado incerto (202), filtros e paginação, webhook (assinatura inválida/ausente/expirada, duplicidade, fora de ordem, divergência de valor, pagamento desconhecido), estornos parciais e totais, reconciliação com backoff e concorrência entre workers, rate limit, Swagger e health checks.

## Segurança

- API keys de alta entropia (256 bits) armazenadas apenas como hash SHA-256; exibidas uma única vez e rotacionáveis.
- Comparação de tokens e assinaturas em tempo constante.
- Autenticação executada depois do rate limit: tentativas de força bruta também são limitadas.
- Isolamento por merchant em todas as consultas; recursos de outro merchant retornam 404 (não revelam existência).
- Webhook com HMAC sobre o corpo bruto, janela anti-replay, validação de `app_id`, valor e moeda.
- Validação estrita de entrada (campos desconhecidos são rejeitados), CPF/CNPJ com dígitos verificadores (incluindo o CNPJ alfanumérico), limite de 64 KB por requisição.
- Headers de segurança com Helmet (CSP, HSTS, `nosniff`...), `X-Request-Id` sanitizado.
- Credenciais apenas em variáveis de ambiente; logs com redação de `X-API-Key`, `X-Admin-Token`, `Authorization` e `Pagsmile-Signature`; documento do cliente armazenado mascarado.
- Container executando como usuário não-root, imagem multi-stage sem dependências de desenvolvimento.

## API hospedada

Não há deploy público no momento. A API roda localmente via Docker Compose; a imagem é compatível com qualquer plataforma de containers (Render, Railway, Fly.io) bastando configurar as variáveis de ambiente e executar o serviço de migrations.

## Limitações e próximos passos

- Cartão de crédito não foi implementado: exige tokenização no front-end com o SDK JavaScript da Pagsmile, fora do escopo de uma API sem interface.
- A Pagsmile não expõe consulta de estornos; o resultado final do estorno depende do webhook.
- O fuso horário esperado no campo `timestamp` não é explícito na documentação; está configurável em `PAGSMILE_TIMEZONE`.
- Próximos passos: outbox para notificar os merchants via webhooks próprios, métricas (OpenTelemetry/Prometheus), escopos por API key e múltiplas chaves ativas por merchant.
