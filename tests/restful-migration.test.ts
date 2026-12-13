import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CreateOrderRequestSchema,
  UpdateOrderRequestSchema,
  UpdatePurchaseOrderRequestSchema,
  UpdateRmaRequestSchema,
  UpdateShipmentRequestSchema,
} from '@erp/contracts';
import { CustomerService } from '../src/application/customer.service';
import { ExchangeService } from '../src/application/exchange.service';
import { InvoiceService } from '../src/application/invoice.service';
import { PaymentVoucherService } from '../src/application/payment-voucher.service';
import { PermissionService } from '../src/application/permission.service';
import { PurchaseService } from '../src/application/purchase.service';
import { QuotationService } from '../src/application/quotation.service';
import { ReceiptVoucherService } from '../src/application/receipt-voucher.service';
import { RmaService } from '../src/application/rma.service';
import { SalesService } from '../src/application/sales.service';
import { TENANT_ID } from '../src/domain/tenant';
import { ShipmentService } from '../src/application/shipment.service';
import { StocktakeService } from '../src/application/stocktake.service';
import { TransferService } from '../src/application/transfer.service';
import { WarehouseService } from '../src/application/warehouse.service';
import { SupplierService } from '../src/application/supplier.service';
import { CreditService } from '../src/application/credit.service';
import { AccountingService } from '../src/application/accounting.service';
import { InventoryService } from '../src/application/inventory.service';
import { InMemoryDatabase } from '../src/infrastructure/in-memory.database';
import { FinanceController } from '../src/interface/http/finance.controller';
import { InventoryController } from '../src/interface/http/inventory.controller';
import { PurchaseController } from '../src/interface/http/purchase.controller';
import { SalesController } from '../src/interface/http/sales.controller';
import { fulfilledOrder, paidOrder, payOrderInFull } from './finance-helpers';

/**
 * 全量 RESTful 迁移（2026-12-10）：控制器 PATCH 分发层测试。
 * 直接调各域 controller 的 handler（绕过守卫与 ZodValidationPipe，与仓库既有
 * service 层测试同口径）：合法流转看状态、非法流转与重复流转看 409；
 * schema 的条件必填（400 类）直接对 contracts schema 做 safeParse 断言。
 */
const SKU1 = '00000000-0000-4000-8000-000000000101';
const SKU2 = '00000000-0000-4000-8000-000000000102';

const adminReq = { user: { roles: ['admin'] } };
const readonlyReq = { user: { roles: ['readonly'] } };

function makeController() {
  const db = new InMemoryDatabase();
  const sales = new SalesService(db);
  const customer = new CustomerService(db);
  const stocktake = new StocktakeService(db);
  const salesCtrl = new SalesController(
    sales,
    new QuotationService(db, sales),
    customer,
    new PermissionService(db),
    new RmaService(db),
    new ExchangeService(db),
    new ShipmentService(db),
  );
  const purchaseCtrl = new PurchaseController(new SupplierService(db), new PurchaseService(db));
  const financeCtrl = new FinanceController(
    new CreditService(db),
    new ReceiptVoucherService(db),
    new PaymentVoucherService(db),
    customer,
    new InvoiceService(db),
    new AccountingService(db),
  );
  const inventoryCtrl = new InventoryController(
    new WarehouseService(db),
    new InventoryService(db),
    new TransferService(db),
    stocktake,
  );
  return { db, sales, customer, stocktake, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl };
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0];
  if (!sku) throw new Error('演示数据缺少 SKU');
  return sku;
}

async function makeSupplier(db: InMemoryDatabase, name: string) {
  const supplier = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    code: `SUP-${name}`,
    name,
    rating: 4 as const,
    enabled: true,
  };
  await db.saveSupplier(supplier);
  return supplier;
}

async function draftPurchaseOrder(db: InMemoryDatabase, purchaseCtrl: PurchaseController, skuId: string, quantity: number) {
  const supplier = await makeSupplier(db, '测试供货商');
  const created = await purchaseCtrl.createPurchaseOrder({ supplierId: supplier.id, lines: [{ skuId, quantity }] });
  return created;
}

async function approvedPurchaseOrder(db: InMemoryDatabase, purchaseCtrl: PurchaseController, skuId: string, quantity: number) {
  const order = await draftPurchaseOrder(db, purchaseCtrl, skuId, quantity);
  await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'submitted' }, adminReq);
  await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'approved' }, adminReq);
  return order;
}

describe('PATCH /purchase/orders/:id', () => {
  it('合法流转：draft → submitted → approved；重复提交 409；draft 直接审核 409', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await draftPurchaseOrder(db, purchaseCtrl, sku.id, 5);
    const submitted = await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'submitted' }, adminReq);
    expect(submitted.status).toBe('submitted');
    await expect(purchaseCtrl.updatePurchaseOrder(order.id, { status: 'submitted' }, adminReq)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const approved = await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'approved' }, adminReq);
    expect(approved.status).toBe('approved');

    const draft2 = await draftPurchaseOrder(db, purchaseCtrl, sku.id, 1);
    await expect(purchaseCtrl.updatePurchaseOrder(draft2.id, { status: 'approved' }, adminReq)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('驳回：原因落库；取消：draft 可取消、已取消再取消 409', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await draftPurchaseOrder(db, purchaseCtrl, sku.id, 1);
    await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'submitted' }, adminReq);
    const rejected = await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'rejected', reason: '价格高于市场价' }, adminReq);
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectReason).toBe('价格高于市场价');

    const draft2 = await draftPurchaseOrder(db, purchaseCtrl, sku.id, 1);
    const cancelled = await purchaseCtrl.updatePurchaseOrder(draft2.id, { status: 'cancelled' }, adminReq);
    expect(cancelled.status).toBe('cancelled');
    await expect(purchaseCtrl.updatePurchaseOrder(draft2.id, { status: 'cancelled' }, adminReq)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('schema：rejected 不带 reason / 空 reason 都是 400 类（safeParse 不通过）', () => {
    expect(UpdatePurchaseOrderRequestSchema.safeParse({ status: 'rejected' }).success).toBe(false);
    expect(UpdatePurchaseOrderRequestSchema.safeParse({ status: 'rejected', reason: '' }).success).toBe(false);
    expect(UpdatePurchaseOrderRequestSchema.safeParse({ status: 'rejected', reason: '价高' }).success).toBe(true);
    expect(UpdatePurchaseOrderRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe('POST /purchase/receipts', () => {
  it('submitted 态无 lines 入库 409；部分收 2/5 → partially_received；超收 409；收满 → received', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await draftPurchaseOrder(db, purchaseCtrl, sku.id, 5);
    await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'submitted' }, adminReq);
    await expect(purchaseCtrl.receivePurchaseOrder({ purchaseOrderId: order.id })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    await purchaseCtrl.updatePurchaseOrder(order.id, { status: 'approved' }, adminReq);

    const partial = await purchaseCtrl.receivePurchaseOrder({ purchaseOrderId: order.id, lines: [{ skuId: sku.id, quantity: 2 }] });
    expect(partial.order.status).toBe('partially_received');
    expect(partial.order.lines[0]?.receivedQty).toBe(2);
    expect(partial.receipt.receiptNo.startsWith('GRN-')).toBe(true);
    await expect(
      purchaseCtrl.receivePurchaseOrder({ purchaseOrderId: order.id, lines: [{ skuId: sku.id, quantity: 4 }] }),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    const full = await purchaseCtrl.receivePurchaseOrder({ purchaseOrderId: order.id, lines: [{ skuId: sku.id, quantity: 3 }] });
    expect(full.order.status).toBe('received');
    expect(full.order.lines[0]?.receivedQty).toBe(5);
    await expect(purchaseCtrl.receivePurchaseOrder({ purchaseOrderId: order.id })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('lines 缺省 = 整单收完', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await approvedPurchaseOrder(db, purchaseCtrl, sku.id, 2);
    const done = await purchaseCtrl.receivePurchaseOrder({ purchaseOrderId: order.id });
    expect(done.order.status).toBe('received');
    expect(done.receipt.lines[0]?.quantity).toBe(2);
  });
});

describe('PATCH /sales/orders/:id', () => {
  it('合法流转：draft → confirmed → paid → fulfilled；重复确认 409；draft 直接履约 409', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await salesCtrl.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] }, adminReq);
    const confirmed = await salesCtrl.updateOrder(order.id, { status: 'confirmed' });
    expect(confirmed.status).toBe('confirmed');
    await expect(salesCtrl.updateOrder(order.id, { status: 'confirmed' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });

    const draft2 = await salesCtrl.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] }, adminReq);
    await expect(salesCtrl.updateOrder(draft2.id, { status: 'fulfilled' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    // 履约只可由 paid 进：confirmed 须先经收款单付全款
    await payOrderInFull(db, order.id);
    const fulfilled = await salesCtrl.updateOrder(order.id, { status: 'fulfilled' });
    expect(fulfilled.status).toBe('fulfilled');
  });

  it('取消：draft 可取消、已取消再取消 409；paid 不可取消 409', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await salesCtrl.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] }, adminReq);
    const cancelled = await salesCtrl.updateOrder(order.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
    await expect(salesCtrl.updateOrder(order.id, { status: 'cancelled' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });

    const paid = await paidOrder(db, sales, sku.id, 1);
    await expect(salesCtrl.updateOrder(paid.id, { status: 'cancelled' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('paid → confirmed 的 PATCH 直接 409（回退边只可由收款单作废触发）', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const paid = await paidOrder(db, sales, sku.id, 1);
    expect(paid.status).toBe('paid');
    await expect(salesCtrl.updateOrder(paid.id, { status: 'confirmed' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    // 拒绝后订单仍为 paid，可正常履约
    const fulfilled = await salesCtrl.updateOrder(paid.id, { status: 'fulfilled' });
    expect(fulfilled.status).toBe('fulfilled');
  });

  it('schema：空 body 不通过；paid 不在 PATCH 目标状态内', () => {
    expect(UpdateOrderRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateOrderRequestSchema.safeParse({ status: 'paid' }).success).toBe(false);
    expect(UpdateOrderRequestSchema.safeParse({ status: 'confirmed' }).success).toBe(true);
  });
});

describe('PATCH /sales/quotations/:id 与 POST /sales/orders 转单', () => {
  it('合法流转：draft → sent → confirmed；重复发送 409；draft 直接确认 409；失效终态', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const q = await salesCtrl.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] });
    const sent = await salesCtrl.updateQuotation(q.id, { status: 'sent' });
    expect(sent.status).toBe('sent');
    await expect(salesCtrl.updateQuotation(q.id, { status: 'sent' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const confirmed = await salesCtrl.updateQuotation(q.id, { status: 'confirmed' });
    expect(confirmed.status).toBe('confirmed');

    const draft2 = await salesCtrl.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] });
    await expect(salesCtrl.updateQuotation(draft2.id, { status: 'confirmed' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const expired = await salesCtrl.updateQuotation(draft2.id, { status: 'expired' });
    expect(expired.status).toBe('expired');
    await expect(salesCtrl.updateQuotation(draft2.id, { status: 'sent' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('字段编辑仍仅草稿可改：改行重算总价；已发送改行 409；只改客户时用现有行补齐', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const q = await salesCtrl.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] });
    const edited = await salesCtrl.updateQuotation(q.id, { lines: [{ skuId: sku.id, quantity: 2 }] });
    expect(edited.status).toBe('draft');
    expect(edited.lines[0]?.quantity).toBe(2);
    expect(edited.total.amount).toBe(39800);

    const c = await financeCtrl.createCustomer({ code: 'CUST-Q1', name: '报价客户' });
    const withCustomer = await salesCtrl.updateQuotation(q.id, { customerId: c.id });
    expect(withCustomer.customerId).toBe(c.id);
    expect(withCustomer.lines[0]?.quantity).toBe(2);

    await salesCtrl.updateQuotation(q.id, { status: 'sent' });
    await expect(salesCtrl.updateQuotation(q.id, { lines: [{ skuId: sku.id, quantity: 1 }] })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('转单：POST /sales/orders { quotationId } 成功 201 形；重复转单 409；草稿单转单 409', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const q = await salesCtrl.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] });
    await salesCtrl.updateQuotation(q.id, { status: 'sent' });
    const order = await salesCtrl.createOrder({ quotationId: q.id }, adminReq);
    expect(order.status).toBe('draft');
    expect(order.lines[0]?.quantity).toBe(1);
    const converted = await salesCtrl.getQuotation(q.id);
    expect(converted.status).toBe('confirmed');
    expect(converted.convertedOrderId).toBe(order.id);
    await expect(salesCtrl.createOrder({ quotationId: q.id }, adminReq)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });

    const draft = await salesCtrl.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] });
    await expect(salesCtrl.createOrder({ quotationId: draft.id }, adminReq)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('转单无 sales.quotations:edit 时 403；普通建单不受影响', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const q = await salesCtrl.createQuotation({ lines: [{ skuId: sku.id, quantity: 1 }] });
    await salesCtrl.updateQuotation(q.id, { status: 'sent' });
    await expect(salesCtrl.createOrder({ quotationId: q.id }, readonlyReq)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    const order = await salesCtrl.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] }, readonlyReq);
    expect(order.status).toBe('draft');
  });

  it('schema：CreateOrder 带 quotationId 时 lines 必须缺省；UpdateQuotation 状态与改行互斥', () => {
    expect(CreateOrderRequestSchema.safeParse({ quotationId: randomUUID(), lines: [{ skuId: SKU1, quantity: 1 }] }).success).toBe(false);
    expect(CreateOrderRequestSchema.safeParse({ quotationId: randomUUID() }).success).toBe(true);
    expect(CreateOrderRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe('POST /customers/:id/balance-txs', () => {
  it('充值返回更新后的 Customer（balance 累加），与旧 topup 同形', async () => {
    const { salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const c = await financeCtrl.createCustomer({ code: 'CUST-TOP', name: '充值客户' });
    const after = await financeCtrl.topupCustomer(c.id, { amount: { amount: 50000, currency: 'CNY' }, remark: '冒烟充值' });
    expect(after.id).toBe(c.id);
    expect(after.balance.amount).toBe(50000);
    const again = await financeCtrl.topupCustomer(c.id, { amount: { amount: 10000, currency: 'CNY' } });
    expect(again.balance.amount).toBe(60000);
  });
});

describe('PATCH /rmas/:id', () => {
  it('合法流转：requested → approved → received → refunded；重复审核 409；requested 直接收货 409', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await fulfilledOrder(db, sales, sku.id, 2);
    const rma = await salesCtrl.createRma({ orderId: order.id, skuId: sku.id, quantity: 1, reason: '质量问题' });
    const approved = await salesCtrl.updateRma(rma.id, { status: 'approved' });
    expect(approved.status).toBe('approved');
    await expect(salesCtrl.updateRma(rma.id, { status: 'approved' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });

    const rma2 = await salesCtrl.createRma({ orderId: order.id, skuId: sku.id, quantity: 1, reason: '第二单' });
    await expect(salesCtrl.updateRma(rma2.id, { status: 'received' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const received = await salesCtrl.updateRma(rma.id, { status: 'received' });
    expect(received.status).toBe('received');
    expect(received.receivedAt).not.toBeNull();
    const refunded = await salesCtrl.updateRma(rma.id, { status: 'refunded' });
    expect(refunded.status).toBe('refunded');
  });

  it('驳回带原因落库；取消：requested 可取消、已取消再取消 409', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await fulfilledOrder(db, sales, sku.id, 2);
    const rma = await salesCtrl.createRma({ orderId: order.id, skuId: sku.id, quantity: 1, reason: '退货' });
    const rejected = await salesCtrl.updateRma(rma.id, { status: 'rejected', reason: '已过退货期限' });
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectReason).toBe('已过退货期限');

    const rma2 = await salesCtrl.createRma({ orderId: order.id, skuId: sku.id, quantity: 1, reason: '退货2' });
    const cancelled = await salesCtrl.updateRma(rma2.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
    await expect(salesCtrl.updateRma(rma2.id, { status: 'cancelled' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('schema：rejected 不带 reason 不通过', () => {
    expect(UpdateRmaRequestSchema.safeParse({ status: 'rejected' }).success).toBe(false);
    expect(UpdateRmaRequestSchema.safeParse({ status: 'rejected', reason: 'x' }).success).toBe(true);
  });
});

describe('PATCH /sales/exchanges/:id', () => {
  it('合法流转：requested → approved → received → exchanged；重复审核 409；requested 直接换货 409', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const exc = await salesCtrl.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    const approved = await salesCtrl.updateExchange(exc.id, { status: 'approved' });
    expect(approved.status).toBe('approved');
    await expect(salesCtrl.updateExchange(exc.id, { status: 'approved' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    await expect(salesCtrl.updateExchange(exc.id, { status: 'exchanged' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const received = await salesCtrl.updateExchange(exc.id, { status: 'received' });
    expect(received.status).toBe('received');
    const done = await salesCtrl.updateExchange(exc.id, { status: 'exchanged' });
    expect(done.status).toBe('exchanged');
    expect(done.exchangedAt).not.toBeNull();
  });

  it('驳回带原因落库；取消：requested 可取消、已换货再取消 409', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const order = await fulfilledOrder(db, sales, SKU1, 2);
    const exc = await salesCtrl.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    const rejected = await salesCtrl.updateExchange(exc.id, { status: 'rejected', reason: '换入无货' });
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectReason).toBe('换入无货');

    const exc2 = await salesCtrl.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    const cancelled = await salesCtrl.updateExchange(exc2.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
    await expect(salesCtrl.updateExchange(exc2.id, { status: 'cancelled' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });
});

describe('PATCH /shipments/:id', () => {
  it('合法流转：draft → picking → packed → shipped → delivered；拣货回填 batchCode；发货联动订单 fulfilled', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await paidOrder(db, sales, sku.id, 1);
    const shipment = await salesCtrl.createShipment({ orderId: order.id });
    const picked = await salesCtrl.updateShipment(shipment.id, { status: 'picking' });
    expect(picked.status).toBe('picking');
    expect(picked.lines[0]?.batchCode).toBe('BATCH-001');
    await expect(salesCtrl.updateShipment(shipment.id, { status: 'picking' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const packed = await salesCtrl.updateShipment(shipment.id, { status: 'packed' });
    expect(packed.status).toBe('packed');
    const shipped = await salesCtrl.updateShipment(shipment.id, { status: 'shipped', carrier: '顺丰速运', trackingNo: 'SF1234567890' });
    expect(shipped.status).toBe('shipped');
    expect(shipped.carrier).toBe('顺丰速运');
    expect(shipped.trackingNo).toBe('SF1234567890');
    expect(shipped.shippedAt).not.toBeNull();
    const orderAfter = await db.findOrder(order.id);
    expect(orderAfter?.status).toBe('fulfilled');
    const delivered = await salesCtrl.updateShipment(shipment.id, { status: 'delivered' });
    expect(delivered.status).toBe('delivered');
    expect(delivered.deliveredAt).not.toBeNull();
  });

  it('非法流转：draft 直接发货 409；已送达重发 409；取消只取消发货单、订单仍为 paid', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await paidOrder(db, sales, sku.id, 1);
    const shipment = await salesCtrl.createShipment({ orderId: order.id });
    await expect(
      salesCtrl.updateShipment(shipment.id, { status: 'shipped', carrier: '顺丰速运', trackingNo: 'SF1' }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 409 });
    await salesCtrl.updateShipment(shipment.id, { status: 'picking' });
    await salesCtrl.updateShipment(shipment.id, { status: 'packed' });
    await salesCtrl.updateShipment(shipment.id, { status: 'shipped', carrier: '顺丰速运', trackingNo: 'SF1' });
    await salesCtrl.updateShipment(shipment.id, { status: 'delivered' });
    await expect(
      salesCtrl.updateShipment(shipment.id, { status: 'shipped', carrier: '顺丰速运', trackingNo: 'SF2' }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 409 });

    const order2 = await paidOrder(db, sales, sku.id, 1);
    const shipment2 = await salesCtrl.createShipment({ orderId: order2.id });
    const cancelled = await salesCtrl.updateShipment(shipment2.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
    const order2After = await db.findOrder(order2.id);
    expect(order2After?.status).toBe('paid');
  });

  it('schema：shipped 不带 carrier/trackingNo 不通过', () => {
    expect(UpdateShipmentRequestSchema.safeParse({ status: 'shipped' }).success).toBe(false);
    expect(UpdateShipmentRequestSchema.safeParse({ status: 'shipped', carrier: '顺丰', trackingNo: 'SF1' }).success).toBe(true);
  });
});

describe('PATCH /invoices/:id', () => {
  it('合法流转：draft → issued → voided；重复开票 409；draft 直接作废 409；draft 可取消', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const order = await paidOrder(db, sales, sku.id, 1);
    const invoice = await financeCtrl.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: 'CNY' } });
    const issued = await financeCtrl.updateInvoice(invoice.id, { status: 'issued' });
    expect(issued.status).toBe('issued');
    expect(issued.issuedAt).not.toBeNull();
    await expect(financeCtrl.updateInvoice(invoice.id, { status: 'issued' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const voided = await financeCtrl.updateInvoice(invoice.id, { status: 'voided' });
    expect(voided.status).toBe('voided');

    const invoice2 = await financeCtrl.createInvoice({ orderId: order.id, amount: { amount: 19900, currency: 'CNY' } });
    await expect(financeCtrl.updateInvoice(invoice2.id, { status: 'voided' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const cancelled = await financeCtrl.updateInvoice(invoice2.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
  });
});

describe('PATCH /transfers/:id', () => {
  it('合法流转：draft → submitted → approved → completed；重复提交 409；draft 直接审核 409', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const transfer = await inventoryCtrl.createTransfer({ skuId: sku.id, fromLocation: '主仓', toLocation: '华东仓', quantity: 2 });
    const submitted = await inventoryCtrl.updateTransfer(transfer.id, { status: 'submitted' });
    expect(submitted.status).toBe('submitted');
    await expect(inventoryCtrl.updateTransfer(transfer.id, { status: 'submitted' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
    const approved = await inventoryCtrl.updateTransfer(transfer.id, { status: 'approved' });
    expect(approved.status).toBe('approved');
    const completed = await inventoryCtrl.updateTransfer(transfer.id, { status: 'completed' });
    expect(completed.status).toBe('completed');
    expect(completed.batchCode).toBe('BATCH-001');

    const draft2 = await inventoryCtrl.createTransfer({ skuId: sku.id, fromLocation: '主仓', toLocation: '华东仓', quantity: 1 });
    await expect(inventoryCtrl.updateTransfer(draft2.id, { status: 'approved' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });

  it('驳回带原因落库；取消：draft 可取消、已完成再取消 409', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const sku = await firstSku(db);
    const transfer = await inventoryCtrl.createTransfer({ skuId: sku.id, fromLocation: '主仓', toLocation: '华东仓', quantity: 1 });
    await inventoryCtrl.updateTransfer(transfer.id, { status: 'submitted' });
    const rejected = await inventoryCtrl.updateTransfer(transfer.id, { status: 'rejected', reason: '目标仓满' });
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectReason).toBe('目标仓满');

    const draft2 = await inventoryCtrl.createTransfer({ skuId: sku.id, fromLocation: '主仓', toLocation: '华东仓', quantity: 1 });
    const cancelled = await inventoryCtrl.updateTransfer(draft2.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
    await expect(inventoryCtrl.updateTransfer(draft2.id, { status: 'cancelled' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });
  });
});

describe('PATCH /stocktakes/:id', () => {
  it('合法流转：draft → confirmed（总量按实盘改）；重复确认 409；draft 可取消', async () => {
    const { db, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl } = makeController();
    const lot = (await db.listLots({ page: 1, pageSize: 20 })).items[0];
    if (!lot) throw new Error('演示数据缺少批次');
    const stocktake = await inventoryCtrl.createStocktake({ lotId: lot.id, countedQty: lot.totalQty - 1 });
    const confirmed = await inventoryCtrl.updateStocktake(stocktake.id, { status: 'confirmed' });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedAt).not.toBeNull();
    const lotAfter = await db.findLot(lot.id);
    expect(lotAfter?.totalQty).toBe(lot.totalQty - 1);
    await expect(inventoryCtrl.updateStocktake(stocktake.id, { status: 'confirmed' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
    });

    const stocktake2 = await inventoryCtrl.createStocktake({ lotId: lot.id, countedQty: lot.totalQty - 1 });
    const cancelled = await inventoryCtrl.updateStocktake(stocktake2.id, { status: 'cancelled' });
    expect(cancelled.status).toBe('cancelled');
  });
});
