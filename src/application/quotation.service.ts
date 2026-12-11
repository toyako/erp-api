import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { addMoney, multiplyMoney, zeroMoney } from '../domain/money';
import type {
  CreateQuotationRequest,
  PageQueryParams,
  Quotation,
  QuotationLine,
  SalesOrder,
  UpdateQuotationRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, Page } from '../domain/ports';
import { nextDocNo } from '../domain/doc-no';
import { resolveUnitPrice } from '../domain/pricing';
import { assertQuotationTransition } from '../domain/quotation-state';
import { SalesService, TENANT_ID } from './sales.service';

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
    const quotation: Quotation = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      quotationNo: await nextDocNo('QT', (p) => this.db.listQuotations(p), (q) => q.quotationNo),
      ...(customerId ? { customerId } : {}),
      status: 'draft',
      lines,
      total,
      createdAt: new Date().toISOString(),
    };
    await this.db.saveQuotation(quotation);
    return quotation;
  }

  /** 改报价：仅草稿可改；改客户与行、重算价格；不碰库存 */
  async updateQuotation(id: string, input: UpdateQuotationRequest): Promise<Quotation> {
    const quotation = await this.requireQuotation(id);
    if (quotation.status !== 'draft') {
      throw new DomainError('INVALID_STATE', `报价单 ${quotation.status} 不可修改，仅草稿可改`, 409);
    }
    const customerId =
      input.customerId !== undefined
        ? await this.resolveCustomerId(this.db, input.customerId)
        : quotation.customerId;
    // lines 必传：PATCH handler 在调此处前已补齐（未带 lines 的纯改客户请求用报价单现有行），
    // service 行为不动；contracts 把 UpdateQuotationRequest.lines 放宽为可选后此处不断言会挂 typecheck。
    const { lines, total } = await this.priceLines(this.db, input.lines!);
    const updated: Quotation = {
      ...quotation,
      lines,
      total,
    };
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
   * 转订单：仅 sent / confirmed 且未转过单时可转。
   * 复用销售订单建单事务核（客户校验、定价、库存检查与占用、建单），
   * 建单与报价置 confirmed + 记 convertedOrderId 在同一事务内——
   * 建单失败（库存不足等）时事务回滚，报价不动；已转过单的再转拒绝。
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
      const order = await this.sales.createOrderInTransaction(tx, {
        ...(quotation.customerId ? { customerId: quotation.customerId } : {}),
        lines: quotation.lines.map((line) => ({ skuId: line.skuId, quantity: line.quantity })),
      });
      quotation.status = 'confirmed';
      quotation.convertedOrderId = order.id;
      await tx.saveQuotation(quotation);
      return order;
    });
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
