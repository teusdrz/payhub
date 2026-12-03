import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeOrder {
  outTradeNo: string;
  tradeNo: string;
  method: string;
  amount: string;
  status: string;
  body: Record<string, unknown>;
}

type Behavior =
  | { type: 'error'; code: string; subCode?: string; message?: string; httpStatus?: number }
  | { type: 'http'; status: number; body?: string }
  | { type: 'hang'; ms: number }
  | { type: 'process-then-hang'; ms: number };

export class FakePagsmile {
  readonly orders = new Map<string, FakeOrder>();
  readonly requests: { path: string; body: Record<string, unknown>; authorization?: string }[] = [];
  private readonly queue: Behavior[] = [];
  private server: Server | null = null;
  private sequence = 0;

  constructor(
    private readonly appId: string,
    private readonly securityKey: string,
  ) {}

  get baseUrl(): string {
    const address = this.server?.address() as AddressInfo | null;
    if (!address) throw new Error('Fake Pagsmile is not running');
    return `http://127.0.0.1:${address.port}`;
  }

  async start(port = 0): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server?.listen(port, '127.0.0.1', resolve));
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  reset(): void {
    this.orders.clear();
    this.requests.length = 0;
    this.queue.length = 0;
  }

  enqueue(...behaviors: Behavior[]): void {
    this.queue.push(...behaviors);
  }

  setStatus(outTradeNo: string, status: string): void {
    const order = this.orders.get(outTradeNo);
    if (!order) throw new Error(`Unknown order ${outTradeNo}`);
    order.status = status;
  }

  callsTo(path: string): number {
    return this.requests.filter((request) => request.path === path).length;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
      string,
      unknown
    >;
    const path = req.url ?? '/';
    this.requests.push({ path, body, authorization: req.headers.authorization });

    const behavior = this.queue.shift();
    if (behavior?.type === 'hang') {
      await new Promise((resolve) => setTimeout(resolve, behavior.ms));
      if (!res.destroyed) this.reply(res, 200, { code: '10000', msg: 'Success' });
      return;
    }
    if (behavior?.type === 'http') {
      res.writeHead(behavior.status, { 'Content-Type': 'text/plain' }).end(behavior.body ?? '');
      return;
    }
    if (behavior?.type === 'error') {
      this.reply(res, behavior.httpStatus ?? 200, {
        code: behavior.code,
        msg: 'Business Failed',
        sub_code: behavior.subCode,
        sub_msg: behavior.message ?? behavior.subCode,
      });
      return;
    }

    const expected = `Basic ${Buffer.from(`${this.appId}:${this.securityKey}`).toString('base64')}`;
    if (req.headers.authorization !== expected || body.app_id !== this.appId) {
      this.reply(res, 200, {
        code: '40002',
        msg: 'Business Failed',
        sub_code: 'invalid-signature',
        sub_msg: 'invalid signature',
      });
      return;
    }

    const result = this.route(path, body);
    if (behavior?.type === 'process-then-hang') {
      await new Promise((resolve) => setTimeout(resolve, behavior.ms));
      if (res.destroyed) return;
    }
    this.reply(res, 200, result);
  }

  private route(path: string, body: Record<string, unknown>): Record<string, unknown> {
    if (path === '/trade/pay') return this.pay(body);
    if (path === '/trade/query') return this.query(body);
    if (path === '/trade/refund') return this.refund(body);
    return { code: '40004', msg: 'Method not supported' };
  }

  private pay(body: Record<string, unknown>): Record<string, unknown> {
    const outTradeNo = String(body.out_trade_no);
    if (this.orders.has(outTradeNo)) {
      return {
        code: '40002',
        msg: 'Business Failed',
        sub_code: 'duplicate-out_trade_no',
        sub_msg: 'out_trade_no is duplicate',
      };
    }
    const order: FakeOrder = {
      outTradeNo,
      tradeNo: `2026120300${String(++this.sequence).padStart(9, '0')}`,
      method: String(body.method),
      amount: String(body.order_amount),
      status: 'PROCESSING',
      body,
    };
    this.orders.set(outTradeNo, order);

    const common = {
      code: '10000',
      msg: 'Success',
      trade_no: order.tradeNo,
      out_trade_no: outTradeNo,
      trade_status: 'PROCESSING',
      pay_url: `https://checkout-test.pagsmile.com/${order.tradeNo}`,
    };
    if (order.method === 'PIX') {
      return {
        ...common,
        qr_code: `00020101021226850014br.gov.bcb.pix${order.tradeNo}6304ABCD`,
        qr_code_url: `https://gateway-test.pagsmile.com/qr/${order.tradeNo}.png`,
      };
    }
    return {
      ...common,
      prepay_id: `prepay_${order.tradeNo}`,
      barcode: '34191790010104351004791020150008291070026000',
      bank_code: '34191.79001 01043.510047 91020.150008 2 91070026000',
    };
  }

  private query(body: Record<string, unknown>): Record<string, unknown> {
    const order = this.orders.get(String(body.out_trade_no));
    if (!order) {
      return {
        code: '40002',
        msg: 'Business Failed',
        sub_code: 'trade-not-exist',
        sub_msg: 'trade not exist',
      };
    }
    return {
      code: '10000',
      msg: 'Success',
      trade_no: order.tradeNo,
      out_trade_no: order.outTradeNo,
      trade_status: order.status,
      order_currency: 'BRL',
      order_amount: order.amount,
    };
  }

  private refund(body: Record<string, unknown>): Record<string, unknown> {
    const order = [...this.orders.values()].find(
      (item) => item.tradeNo === body.trade_no || item.outTradeNo === body.out_trade_no,
    );
    if (!order) {
      return {
        code: '40002',
        msg: 'Business Failed',
        sub_code: 'trade-not-exist',
        sub_msg: 'trade not exist',
      };
    }
    return { code: '10000', msg: 'Success', refund_status: 'REFUND_PROCESSING' };
  }

  private reply(res: ServerResponse, status: number, body: Record<string, unknown>): void {
    if (res.destroyed) return;
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }
}
