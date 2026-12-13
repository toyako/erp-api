import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { addMoney, multiplyMoney, zeroMoney } from '../domain/money';
import type {
  CreateQuotationRequest,
  PageQueryParams,
  PriceTier,
  Quotation,
  QuotationLine,
  SalesOrder,
  UpdateQuotationRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { resolveUnitPrice } from '../domain/pricing';
import {
  assertQuotationNotExpired,
  assertQuotationTransition,
  defaultQuotationValidUntil,
} from '../domain/quotation-state';
import { SalesService } from './sales.service';
import { TENANT_ID } from '../domain/tenant';

@Injectable()
export class QuotationService {
  constructor(
    private readonly db: DatabasePort,
    private readonly sales: SalesService,
  ) {}

  async listQuotations(params: PageQueryParams): Promise<Page<Quotation>> {
    const page = await this.db.listQuotations(params);
    return {
      ...page,
      items: await Promise.all(page.items.map((q) => this.withConvertedOrderNo(q))),
    };
  }

  async findQuotation(id: string): Promise<Quotation> {
    return this.withConvertedOrderNo(await this.requireQuotation(id));
  }

  /**
   * 读路径派生填充转单号：按 convertedOrderId 查订单取 orderNo，未转单时不填，
   * 订单已被删时回退 null（详情页显示 ID 前 8 位兜底）。在 service 层做，
   * Prisma 与 InMemory 双适配器都走这里，不用各改一份。
   */
  private async withConvertedOrderNo(quotation: Quotation): Promise<Quotation> {
    if (!quotation.convertedOrderId) return quotation;
    const order = await this.db.findOrder(quotation.convertedOrderId);
    return { ...quotation, convertedOrderNo: order?.orderNo ?? null };
  }

  /**
   * 建报价：金额只由服务端按价格表计算，请求体不含任何金额字段；
   * customerId 传了则校验客户存在；报价不占库存、不产生应收。
   */
  async createQuotation(input: CreateQuotationRequest): Promise<Quotation> {
    const customerId = await this.resolveCustomerId(this.db, input.customerId);
    const { lines, total } = await this.priceLines(this.db, input.lines);
    const now = new Date();
    const quotation: Quotation = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      quotationNo: await nextDocNo('QT', (p) => this.db.listQuotations(p), (q) => q.quotationNo),
      ...(customerId ? { customerId } : {}),
      status: 'draft',
      // 有效期：填了用填的；未填（不传或传 null）默认上海时区今天 +30 天日终。
      // 存量报价 validUntil=null 仍视为不过期（见 domain/quotation-state.ts）。
      validUntil: input.validUntil ?? defaultQuotationValidUntil(now),
      lines,
      total,
      createdAt: now.toISOString(),
    };
    await this.db.saveQuotation(quotation);
    return quotation;
  }

  /**
   * 改报价：客户与行仅草稿可改（重算价格，不碰库存）；有效期 validUntil
   * 草稿/已发送/已确认都可改——过期报价延有效期后再转单的正路。
   */
  async updateQuotation(id: string, input: UpdateQuotationRequest): Promise<Quotation> {
    const quotation = await this.requireQuotation(id);
    const editsContent = input.customerId !== undefined || input.lines !== undefined;
    if (editsContent && quotation.status !== 'draft') {
      throw new DomainError(
        'INVALID_STATE',
        `报价单 ${quotation.status} 不可修改客户与行，仅草稿可改；如需调整请重新报价`,
        409,
      );
    }
    if (!editsContent && !['draft', 'sent', 'confirmed'].includes(quotation.status)) {
      throw new DomainError(
        'INVALID_STATE',
        `报价单 ${quotation.status} 不可修改有效期；如需继续请重新报价`,
        409,
      );
    }
    const customerId =
      input.customerId !== undefined
        ? await this.resolveCustomerId(this.db, input.customerId)
        : quotation.customerId;
    // 只改有效期时不动行与总额（不按现行价重定价，报价价锁定）；改客户/行才重算。
    // 改客户未带 lines 时 handler 已用现有行补齐，priceLines 按现行价重算与旧行为一致。
    const priced = editsContent
      ? await this.priceLines(this.db, input.lines!)
      : { lines: quotation.lines, total: quotation.total };
    const updated: Quotation = {
      ...quotation,
      lines: priced.lines,
      total: priced.total,
    };
    if (input.validUntil !== undefined) updated.validUntil = input.validUntil;
    if (customerId) updated.customerId = customerId;
    else delete updated.customerId;
    await this.db.saveQuotation(updated);
    return updated;
  }

  /** 发送：draft -> sent */
  async sendQuotation(id: string): Promise<Quotation> {
    const quotation = await this.requireQuotation(id);
    assertQuotationTransition(quotation.status, 'sent');
    quotation.status = 'sent';
    await this.db.saveQuotation(quotation);
    return quotation;
  }

  /** 确认：sent -> confirmed（客户接受报价，尚未转单时也可先确认） */
  async confirmQuotation(id: string): Promise<Quotation> {
    const quotation = await this.requireQuotation(id);
    assertQuotationTransition(quotation.status, 'confirmed');
    quotation.status = 'confirmed';
    await this.db.saveQuotation(quotation);
    return quotation;
  }

  /** 失效：draft | sent -> expired，终态，不删数据 */
  async expireQuotation(id: string): Promise<Quotation> {
    const quotation = await this.requireQuotation(id);
    assertQuotationTransition(quotation.status, 'expired');
    quotation.status = 'expired';
    await this.db.saveQuotation(quotation);
    return quotation;
  }

  /**
   * 转订单：仅 sent / confirmed、未转过单且报价未过期时可转（发送 / 确认不拦过期，只拦转单）。
   * 复用销售订单建单事务核（客户校验、库存检查与占用、信用额度校验、建单），
   * 但订单行单价按报价行单价成交，不按现行阶梯价重定价——报价即锁价；
   * 信用额度随之按报价总额校验。建单与报价置 confirmed + 记 convertedOrderId
   * 在同一事务内，建单失败（库存不足、超额度等）时事务回滚，报价不动。
   */
  async convertQuotation(id: string): Promise<SalesOrder> {
    return this.db.runInTransaction(async (tx) => {
      const quotation = await tx.findQuotation(id);
      if (!quotation) throw new DomainError('NOT_FOUND', `报价单 ${id} 不存在`, 404);
      if (quotation.convertedOrderId) {
        throw new DomainError(
          'INVALID_STATE',
          `报价单 ${quotation.quotationNo} 已转成订单，不可重复转单`,
          409,
        );
      }
      if (quotation.status !== 'sent' && quotation.status !== 'confirmed') {
        throw new DomainError(
          'INVALID_STATE',
          `报价单 ${quotation.status} 不可转单，仅已发送或已确认可转`,
          409,
        );
      }
      assertQuotationNotExpired(quotation.validUntil);
      const order = await this.sales.createOrderInTransaction(
        this.quotationPricedTx(tx, quotation),
        {
          ...(quotation.customerId ? { customerId: quotation.customerId } : {}),
          lines: quotation.lines.map((line) => ({ skuId: line.skuId, quantity: line.quantity })),
        },
      );
      this.assertOrderPricedAsQuoted(order, quotation);
      quotation.status = 'confirmed';
      quotation.convertedOrderId = order.id;
      await tx.saveQuotation(quotation);
      return order;
    });
  }

  /**
   * 转单取价视图：销售建单核强制服务端定价（resolveUnitPrice 查阶梯价 / 现行价，
   * CreateOrderRequest 不接收金额），无法直接传报价单价。故在同一事务内给建单核
   * 传一个只改取价来源的 tx 视图——findBestPriceTier 按 (skuId, quantity) 逐行
   * 返回报价行单价（同 SKU 多行不同量 / 不同价按行序逐个取），其余仓储方法原样
   * 透传并 bind 回真实 tx，占用、信用校验、建单仍走 sales 原核、不复制一份。
   * 队列无匹配行时回落真实取价，由 assertOrderPricedAsQuoted 兜底拦截。
   * 后续若建单核开放显式定价入参，应以之替代本视图。
   */
  private quotationPricedTx(tx: DatabasePort, quotation: Quotation): DatabasePort {
    const queued = new Map<string, QuotationLine[]>();
    for (const line of quotation.lines) {
      const key = `${line.skuId}:${line.quantity}`;
      const bucket = queued.get(key) ?? [];
      bucket.push(line);
      queued.set(key, bucket);
    }
    return new Proxy(tx, {
      get: (target, prop, receiver) => {
        if (prop === 'findBestPriceTier') {
          return async (
            skuId: string,
            quantity: number,
            channelCode: string,
          ): Promise<PriceTier | null> => {
            const line = queued.get(`${skuId}:${quantity}`)?.shift();
            if (!line) return target.findBestPriceTier(skuId, quantity, channelCode);
            return {
              id: line.id,
              tenantId: TENANT_ID,
              skuId: line.skuId,
              channelCode,
              minQty: line.quantity,
              price: { ...line.unitPrice },
              enabled: true,
            };
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /**
   * 转单后核对：订单逐行单价与总额必须等于报价行单价重算结果。
   * 建单核取价方式若变化导致报价价没被用上，整事务回滚报错，
   * 绝不静默按现行价成交。
   */
  private assertOrderPricedAsQuoted(order: SalesOrder, quotation: Quotation): void {
    let total = zeroMoney(quotation.total.currency);
    for (const line of quotation.lines) {
      total = addMoney(total, multiplyMoney(line.unitPrice, line.quantity));
    }
    const mismatch =
      order.lines.length !== quotation.lines.length ||
      order.lines.some((line, index) => {
        const quoted = quotation.lines[index];
        return (
          !quoted ||
          line.skuId !== quoted.skuId ||
          line.quantity !== quoted.quantity ||
          line.unitPrice.amount !== quoted.unitPrice.amount ||
          line.unitPrice.currency !== quoted.unitPrice.currency
        );
      }) ||
      order.total.amount !== total.amount ||
      order.total.currency !== total.currency;
    if (mismatch) {
      throw new DomainError(
        'INTERNAL',
        '报价转单价格校验失败：订单价与报价价不一致，已回滚，请重试或联系管理员',
        500,
      );
    }
  }

  /** 逐行取价：SKU 不存在 404；阶梯价优先、无档回落现行价、未定价 404（与销售订单同口径） */
  private async priceLines(
    db: DatabasePort,
    items: { skuId: string; quantity: number }[],
  ): Promise<{ lines: QuotationLine[]; total: { amount: number; currency: string } }> {
    const lines: QuotationLine[] = [];
    let total = zeroMoney();
    for (const item of items) {
      const sku = await db.findSku(item.skuId);
      if (!sku) throw new DomainError('NOT_FOUND', `SKU ${item.skuId} 不存在`, 404);
      const { price } = await resolveUnitPrice(db, sku.id, item.quantity);
      total = addMoney(total, multiplyMoney(price, item.quantity));
      lines.push({
        id: randomUUID(),
        skuId: sku.id,
        quantity: item.quantity,
        unitPrice: price,
      });
    }
    return { lines, total };
  }

  private async resolveCustomerId(
    db: DatabasePort,
    customerId?: string | null,
  ): Promise<string | undefined> {
    if (!customerId) return undefined;
    const customer = await db.findCustomer(customerId);
    if (!customer) throw new DomainError('NOT_FOUND', `客户 ${customerId} 不存在`, 404);
    return customer.id;
  }

  private async requireQuotation(id: string): Promise<Quotation> {
    const quotation = await this.db.findQuotation(id);
    if (!quotation) throw new DomainError('NOT_FOUND', `报价单 ${id} 不存在`, 404);
    return quotation;
  }
}
