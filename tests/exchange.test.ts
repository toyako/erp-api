import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach } from 'vitest';
import { ExchangeService } from '../src/application/exchange.service';
import { RmaService } from '../src/application/rma.service';
import { SalesService } from '../src/application/sales.service';
import { InMemoryDatabase } from '../src/infrastructure/in-memory.database';
import { fulfilledOrder } from './finance-helpers';

const SKU1 = '00000000-0000-4000-8000-000000000101';
const SKU2 = '00000000-0000-4000-8000-000000000102';

/** InMemory 种子价：SKU-001 ¥199、SKU-002 ¥299；BATCH-001 100 件、BATCH-002 50 件 */
describe('第 8 批：换货流程', () => {
  let db: InMemoryDatabase;
  let sales: SalesService;
  let rma: RmaService;
  let exchange: ExchangeService;

  beforeEach(() => {
    db = new InMemoryDatabase();
    sales = new SalesService(db);
    rma = new RmaService(db);
    exchange = new ExchangeService(db);
  });


  async function lotBySku(skuId: string) {
    const lots = await db.listLots({ page: 1, pageSize: 20 });
    return lots.items.find((l) => l.skuId === skuId);
  }

  it('建单：差价服务端算（换入 ¥299 − 退货 ¥199 = +¥100），状态 requested', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    expect(exc.status).toBe('requested');
    expect(exc.exchangeNo.startsWith('EXC-')).toBe(true);
    expect(exc.diffAmount).toEqual({ amount: 10000, currency: 'CNY' });
    expect(exc.rejectReason).toBeNull();
  });

  it('建单校验：未发货订单 409、超可退余量 409、换入 SKU 不存在 404', async () => {
    const draft = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] });
    await expect(exchange.createExchange({ orderId: draft.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 })).rejects.toMatchObject({ status: 409 });
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    await expect(exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 2, exchangeSkuId: SKU2, exchangeQty: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: randomUUID(), exchangeQty: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(exchange.createExchange({ orderId: order.id, returnSkuId: SKU2, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 })).rejects.toMatchObject({ status: 400 });
  });

  it('换货与退货共享可退余量：已审核的退货占掉余量后，换货建单 409', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const r = await rma.createRma({ orderId: order.id, skuId: SKU1, quantity: 1, reason: '退货' });
    await rma.approveRma(r.id);
    await expect(exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it('全链路：审核 → 收货回补库存（BATCH-001 99→100）→ 完成换货扣新 SKU（BATCH-002 50→49）', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    expect((await lotBySku(SKU1))?.totalQty).toBe(99);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await exchange.approveExchange(exc.id);
    const received = await exchange.receiveExchange(exc.id);
    expect(received.status).toBe('received');
    expect(received.receivedAt).not.toBeNull();
    expect((await lotBySku(SKU1))?.totalQty).toBe(100);
    const done = await exchange.completeExchange(exc.id);
    expect(done.status).toBe('exchanged');
    expect(done.exchangedAt).not.toBeNull();
    expect((await lotBySku(SKU2))?.totalQty).toBe(49);
    expect((await lotBySku(SKU2))?.availableQty).toBe(49);
  });

  it('完成换货时换入 SKU 库存不足 409', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 100 });
    await exchange.approveExchange(exc.id);
    await exchange.receiveExchange(exc.id);
    await expect(exchange.completeExchange(exc.id)).rejects.toMatchObject({ status: 409 });
  });

  it('requested 起即占余量：退货待审核占满后换货拦截，换货待审核占满后退货拦截', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    await rma.createRma({ orderId: order.id, skuId: SKU1, quantity: 1, reason: '退货待审核' });
    await expect(
      exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 }),
    ).rejects.toMatchObject({ code: 'RETURN_QUANTITY_EXCEEDED', status: 409 });

    const order2 = await fulfilledOrder(db, sales, SKU1, 1);
    await exchange.createExchange({ orderId: order2.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await expect(
      rma.createRma({ orderId: order2.id, skuId: SKU1, quantity: 1, reason: '退货' }),
    ).rejects.toMatchObject({ code: 'RETURN_QUANTITY_EXCEEDED', status: 409 });
  });

  it('审核复查余量：存量脏数据累计超量时审核拦截', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const legit = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await exchange.approveExchange(legit.id);
    const dirtyId = randomUUID();
    await db.saveExchange({
      id: dirtyId,
      tenantId: '00000000-0000-4000-8000-000000000001',
      exchangeNo: 'EXC-DIRTY-001',
      orderId: order.id,
      returnSkuId: SKU1,
      returnQty: 1,
      exchangeSkuId: SKU2,
      exchangeQty: 1,
      diffAmount: { amount: 10000, currency: 'CNY' },
      status: 'requested',
      rejectReason: null,
      createdAt: new Date().toISOString(),
      receivedAt: null,
      exchangedAt: null,
    });
    await expect(exchange.approveExchange(dirtyId)).rejects.toMatchObject({
      code: 'RETURN_QUANTITY_EXCEEDED',
      status: 409,
    });
    expect((await exchange.findExchange(dirtyId)).status).toBe('requested');
  });

  it('换货限已送达：有发货单未送达拦截，送达后放行', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const shipment = {
      id: randomUUID(),
      tenantId: '00000000-0000-4000-8000-000000000001',
      shipmentNo: 'SHP-TEST-EXC',
      orderId: order.id,
      orderNo: order.orderNo,
      status: 'shipped' as const,
      lines: [{ skuId: SKU1, quantity: 1, batchCode: null }],
      carrier: '顺丰',
      trackingNo: 'SF002',
      createdAt: new Date().toISOString(),
      shippedAt: new Date().toISOString(),
      deliveredAt: null,
    };
    await db.saveShipment(shipment);
    await expect(
      exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 409 });
    await db.saveShipment({ ...shipment, status: 'delivered' as const, deliveredAt: new Date().toISOString() });
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    expect(exc.status).toBe('requested');
  });

  it('已收货禁取消：received 取消拦截引导退货，approved 仍可取消', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 2);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await exchange.approveExchange(exc.id);
    await exchange.receiveExchange(exc.id);
    await expect(exchange.cancelExchange(exc.id)).rejects.toMatchObject({
      code: 'DOCUMENT_NOT_CANCELLABLE',
      status: 409,
    });
    expect((await exchange.findExchange(exc.id)).status).toBe('received');

    const exc2 = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await exchange.approveExchange(exc2.id);
    const cancelled = await exchange.cancelExchange(exc2.id);
    expect(cancelled.status).toBe('cancelled');
  });

  it('差价>0 完成换货生成已确认收款单挂预收、不核销订单，并生成总账凭证', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await exchange.approveExchange(exc.id);
    await exchange.receiveExchange(exc.id);
    await exchange.completeExchange(exc.id);

    const receipts = (await db.listReceiptVouchers({ page: 1, pageSize: 50 })).items.filter((v) =>
      v.remark?.includes(exc.exchangeNo),
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: 'confirmed', amount: { amount: 10000, currency: 'CNY' } });
    expect(receipts[0]!.orderId ?? null).toBeNull();
    const allocations = (await db.listAllocations({ page: 1, pageSize: 50 })).items;
    expect(allocations.some((a) => a.docId === receipts[0]!.id)).toBe(false);
    const vouchers = (await db.listVouchers({ page: 1, pageSize: 50 }, { sourceType: 'receipt_voucher', sourceId: receipts[0]!.id })).items;
    expect(vouchers).toHaveLength(1);
    expect(vouchers[0]!.status).toBe('posted');
  });

  it('差价<0 完成换货生成已确认付款单退款；差价=0 不生成收付款单', async () => {
    const order = await fulfilledOrder(db, sales, SKU2, 1);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU2, returnQty: 1, exchangeSkuId: SKU1, exchangeQty: 1 });
    expect(exc.diffAmount).toEqual({ amount: -10000, currency: 'CNY' });
    await exchange.approveExchange(exc.id);
    await exchange.receiveExchange(exc.id);
    await exchange.completeExchange(exc.id);
    const payments = (await db.listPaymentVouchers({ page: 1, pageSize: 50 })).items.filter((v) =>
      v.remark?.includes(exc.exchangeNo),
    );
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ status: 'confirmed', amount: { amount: 10000, currency: 'CNY' } });

    const order2 = await fulfilledOrder(db, sales, SKU1, 1);
    const even = await exchange.createExchange({ orderId: order2.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU1, exchangeQty: 1 });
    expect(even.diffAmount).toEqual({ amount: 0, currency: 'CNY' });
    await exchange.approveExchange(even.id);
    await exchange.receiveExchange(even.id);
    await exchange.completeExchange(even.id);
    const allReceipts = (await db.listReceiptVouchers({ page: 1, pageSize: 50 })).items;
    const allPayments = (await db.listPaymentVouchers({ page: 1, pageSize: 50 })).items;
    expect(allReceipts.some((v) => v.remark?.includes(even.exchangeNo))).toBe(false);
    expect(allPayments.some((v) => v.remark?.includes(even.exchangeNo))).toBe(false);
  });

  it('驳回：空原因 400、原因落库、终态不可再审', async () => {
    const order = await fulfilledOrder(db, sales, SKU1, 1);
    const exc = await exchange.createExchange({ orderId: order.id, returnSkuId: SKU1, returnQty: 1, exchangeSkuId: SKU2, exchangeQty: 1 });
    await expect(exchange.rejectExchange(exc.id, '')).rejects.toMatchObject({ status: 400 });
    const rejected = await exchange.rejectExchange(exc.id, '商品已拆封');
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectReason).toBe('商品已拆封');
    await expect(exchange.approveExchange(exc.id)).rejects.toMatchObject({ status: 409 });
  });
});
