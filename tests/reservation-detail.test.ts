import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { StockReservationPageSchema, StockReservationSchema } from '@erp/contracts';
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
import { PERMISSION_KEY } from '../src/interface/http/auth.guard';
import { FinanceController } from '../src/interface/http/finance.controller';
import { InventoryController } from '../src/interface/http/inventory.controller';
import { PurchaseController } from '../src/interface/http/purchase.controller';
import { SalesController } from '../src/interface/http/sales.controller';
import { payOrderInFull } from './finance-helpers';

/**
 * 占用明细表：建单逐批占用落记录、取消/履约按记录回原批、盘点超占 LIFO 释放、
 * 存量旧单（无记录）走旧聚合逻辑、两个占用明细查询接口。
 * 「部分履约后取消」在现状态机不可达（paid/fulfilled 均不可取消），
 * 部分释放场景用「盘点释放一部分占用后取消只释放记录剩余」覆盖。
 */
const SKU1 = '00000000-0000-4000-8000-000000000101';
const SKU2 = '00000000-0000-4000-8000-000000000102';
const LOT1 = '00000000-0000-4000-8000-000000000201'; // BATCH-001 主仓（种子）
const MISSING = '00000000-0000-4000-8000-000000000999';

function makeEnv() {
  const db = new InMemoryDatabase();
  const sales = new SalesService(db);
  const customer = new CustomerService(db);
  const stocktake = new StocktakeService(db);
  const shipment = new ShipmentService(db);
  const permissions = new PermissionService(db);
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
  return { db, sales, stocktake, shipment, permissions, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl };
}

async function setLot(db: InMemoryDatabase, id: string, availableQty: number, reservedQty: number) {
  const lot = await db.findLot(id);
  if (!lot) throw new Error(`批次 ${id} 不存在`);
  lot.availableQty = availableQty;
  lot.reservedQty = reservedQty;
  lot.totalQty = availableQty + reservedQty;
  await db.saveLot(lot);
  return lot;
}

/** SKU1 两批：BATCH-001 主仓 3 件 + BATCH-003 华东仓 10 件（占用顺序即此序） */
async function makeTwoLots(db: InMemoryDatabase) {
  await setLot(db, LOT1, 3, 0);
  const lotEast = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    skuId: SKU1,
    batchCode: 'BATCH-003',
    location: '华东仓',
    availableQty: 10,
    reservedQty: 0,
    totalQty: 10,
  };
  await db.saveLot(lotEast);
  return lotEast;
}

async function reservationsOf(db: InMemoryDatabase, orderId: string) {
  return (await db.listReservations({ page: 1, pageSize: 200 }, { orderId })).items;
}

/** 存量旧单：直接落订单 + 手工聚合占用，无占用明细记录 */
async function makeLegacyOrder(db: InMemoryDatabase, status: 'draft' | 'paid', quantity: number) {
  const order = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    orderNo: `SO-LEGACY-${status}`,
    status,
    lines: [{ id: randomUUID(), skuId: SKU1, quantity, unitPrice: { amount: 19900, currency: 'CNY' } }],
    total: { amount: 19900 * quantity, currency: 'CNY' },
    createdAt: '2026-11-16T00:00:00.000Z',
  };
  await db.saveOrder(order);
  return order;
}

describe('占用明细：建单逐批占用', () => {
  it('多仓占用：主仓不足华东仓补足，记录逐批正确，批汇总与记录合计一致；取消逐仓释放回原批', async () => {
    const { db, sales } = makeEnv();
    const lotEast = await makeTwoLots(db);

    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 8 }] });
    const records = await reservationsOf(db, order.id);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      orderId: order.id, orderNo: order.orderNo, orderLineId: order.lines[0]!.id,
      skuId: SKU1, lotId: LOT1, batchCode: 'BATCH-001', location: '主仓',
      quantity: 3, remainingQty: 3, status: 'active', closedAt: null,
    });
    expect(records[1]).toMatchObject({
      lotId: lotEast.id, batchCode: 'BATCH-003', location: '华东仓',
      quantity: 5, remainingQty: 5, status: 'active', closedAt: null,
    });
    expect(StockReservationSchema.safeParse(records[0]).success).toBe(true);

    const lot1 = await db.findLot(LOT1);
    const lot2 = await db.findLot(lotEast.id);
    expect(lot1).toMatchObject({ availableQty: 0, reservedQty: 3, totalQty: 3 });
    expect(lot2).toMatchObject({ availableQty: 5, reservedQty: 5, totalQty: 10 });
    const recordSum = records.reduce((n, r) => n + r.remainingQty, 0);
    expect(recordSum).toBe(lot1!.reservedQty + lot2!.reservedQty);

    await sales.cancelOrder(order.id);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 3, reservedQty: 0, totalQty: 3 });
    expect(await db.findLot(lotEast.id)).toMatchObject({ availableQty: 10, reservedQty: 0, totalQty: 10 });
    for (const record of await reservationsOf(db, order.id)) {
      expect(record.status).toBe('released');
      expect(record.remainingQty).toBe(0);
      expect(record.closedAt).not.toBeNull();
    }
  });

  it('同一订单多行同 SKU：逐行占用，前行占用影响后行分配', async () => {
    const { db, sales } = makeEnv();
    await makeTwoLots(db);
    const order = await sales.createOrder({
      lines: [{ skuId: SKU1, quantity: 2 }, { skuId: SKU1, quantity: 4 }],
    });
    const records = await reservationsOf(db, order.id);
    expect(records.map((r) => [r.orderLineId === order.lines[0]!.id ? 'L1' : 'L2', r.batchCode, r.quantity]))
      .toEqual([['L1', 'BATCH-001', 2], ['L2', 'BATCH-001', 1], ['L2', 'BATCH-003', 3]]);
  });

  it('总 available 不足仍 409 INSUFFICIENT_STOCK，且无记录、批字段不变', async () => {
    const { db, sales } = makeEnv();
    const lotEast = await makeTwoLots(db);
    await expect(sales.createOrder({ lines: [{ skuId: SKU1, quantity: 14 }] }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', status: 409 });
    expect((await db.listReservations({ page: 1, pageSize: 20 })).total).toBe(0);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 3, reservedQty: 0 });
    expect(await db.findLot(lotEast.id)).toMatchObject({ availableQty: 10, reservedQty: 0 });
  });

  it('多行建单中途失败事务回滚：先行占用与记录不留半截', async () => {
    const { db, sales } = makeEnv();
    await makeTwoLots(db);
    await expect(sales.createOrder({
      lines: [{ skuId: SKU1, quantity: 2 }, { skuId: SKU2, quantity: 999 }],
    })).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', status: 409 });
    expect((await db.listReservations({ page: 1, pageSize: 20 })).total).toBe(0);
    expect((await db.listOrders({ page: 1, pageSize: 20 })).total).toBe(0);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 3, reservedQty: 0 });
  });
});

describe('占用明细：履约扣减与部分释放后取消', () => {
  it('履约扣减走记录：多批占用各批 reserved/total 正确，记录 consumed', async () => {
    const { db, sales } = makeEnv();
    const lotEast = await makeTwoLots(db);
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 8 }] });
    await sales.confirmOrder(order.id);
    await payOrderInFull(db, order.id);
    await sales.fulfillOrder(order.id);

    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 0, reservedQty: 0, totalQty: 0 });
    expect(await db.findLot(lotEast.id)).toMatchObject({ availableQty: 5, reservedQty: 0, totalQty: 5 });
    for (const record of await reservationsOf(db, order.id)) {
      expect(record.status).toBe('consumed');
      expect(record.remainingQty).toBe(0);
      expect(record.closedAt).not.toBeNull();
    }
  });

  it('盘点释放一部分占用后取消：只释放记录剩余，不推算补齐', async () => {
    const { db, sales, stocktake } = makeEnv();
    const lotEast = await makeTwoLots(db);
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 8 }] });

    // 华东仓批实盘 4 < 占用 5：excess 1 从该批记录释放，remainingQty 5 -> 4
    const stk = await stocktake.createStocktake({ lotId: lotEast.id, countedQty: 4 });
    await stocktake.confirmStocktake(stk.id);
    expect(await db.findLot(lotEast.id)).toMatchObject({ availableQty: 0, reservedQty: 4, totalQty: 4 });
    const records = await reservationsOf(db, order.id);
    expect(records[1]).toMatchObject({ quantity: 5, remainingQty: 4, status: 'active' });

    await sales.cancelOrder(order.id);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 3, reservedQty: 0, totalQty: 3 });
    // 只释放剩余 4 回华东仓（不是原始 5），available 不超过 total
    expect(await db.findLot(lotEast.id)).toMatchObject({ availableQty: 4, reservedQty: 0, totalQty: 4 });
  });
});

describe('占用明细：盘点超占 LIFO 释放', () => {
  it('实盘小于占用：后建先释、部分释放 remainingQty 正确、批不变量成立', async () => {
    const { db, sales, stocktake } = makeEnv();
    await setLot(db, LOT1, 10, 0);
    const orderA = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 4 }] });
    const orderB = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 4 }] });
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 2, reservedQty: 8, totalQty: 10 });

    // 实盘 5：excess 3 先释后建的 B（4 -> 1），A 不动
    const stk1 = await stocktake.createStocktake({ lotId: LOT1, countedQty: 5 });
    await stocktake.confirmStocktake(stk1.id);
    let lot = await db.findLot(LOT1);
    expect(lot).toMatchObject({ availableQty: 0, reservedQty: 5, totalQty: 5 });
    expect(lot!.totalQty).toBe(lot!.availableQty + lot!.reservedQty);
    expect((await reservationsOf(db, orderA.id))[0]).toMatchObject({ remainingQty: 4, status: 'active' });
    expect((await reservationsOf(db, orderB.id))[0]).toMatchObject({ remainingQty: 1, status: 'active' });

    // 实盘 2：excess 3 释完 B（1 -> 0 结清）再释 A（4 -> 2）
    const stk2 = await stocktake.createStocktake({ lotId: LOT1, countedQty: 2 });
    await stocktake.confirmStocktake(stk2.id);
    lot = await db.findLot(LOT1);
    expect(lot).toMatchObject({ availableQty: 0, reservedQty: 2, totalQty: 2 });
    expect(lot!.totalQty).toBe(lot!.availableQty + lot!.reservedQty);
    expect((await reservationsOf(db, orderA.id))[0]).toMatchObject({ remainingQty: 2, status: 'active' });
    const recordB = (await reservationsOf(db, orderB.id))[0]!;
    expect(recordB).toMatchObject({ remainingQty: 0, status: 'released' });
    expect(recordB.closedAt).not.toBeNull();
  });

  it('记录不够释的部分（存量聚合）直接减批 reserved', async () => {
    const { db, sales, stocktake } = makeEnv();
    // 存量聚合占用 5（无记录）+ 新单记录占用 5
    await setLot(db, LOT1, 5, 5);
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 5 }] });
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 0, reservedQty: 10, totalQty: 10 });

    // 实盘 3：excess 7，记录释 5 结清，余 2 减存量聚合，reserved = min(10, 3) = 3
    const stk = await stocktake.createStocktake({ lotId: LOT1, countedQty: 3 });
    await stocktake.confirmStocktake(stk.id);
    const lot = await db.findLot(LOT1);
    expect(lot).toMatchObject({ availableQty: 0, reservedQty: 3, totalQty: 3 });
    expect(lot!.totalQty).toBe(lot!.availableQty + lot!.reservedQty);
    expect((await reservationsOf(db, order.id))[0]).toMatchObject({ remainingQty: 0, status: 'released' });
  });
});

describe('占用明细：存量旧单兼容', () => {
  it('旧单（无记录、批 reserved 非零）取消走旧聚合逻辑', async () => {
    const { db, sales } = makeEnv();
    await setLot(db, LOT1, 92, 8);
    const order = await makeLegacyOrder(db, 'draft', 8);
    await sales.cancelOrder(order.id);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 100, reservedQty: 0, totalQty: 100 });
  });

  it('旧单履约走旧聚合逻辑', async () => {
    const { db, sales } = makeEnv();
    await setLot(db, LOT1, 92, 8);
    const order = await makeLegacyOrder(db, 'paid', 8);
    await sales.fulfillOrder(order.id);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 92, reservedQty: 0, totalQty: 92 });
  });

  it('记录已被盘点全释放的新单取消不回落旧逻辑（避免重复释放）', async () => {
    const { db, sales, stocktake } = makeEnv();
    await setLot(db, LOT1, 10, 0);
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 4 }] });
    const stk = await stocktake.createStocktake({ lotId: LOT1, countedQty: 0 });
    await stocktake.confirmStocktake(stk.id);
    expect((await reservationsOf(db, order.id))[0]).toMatchObject({ remainingQty: 0, status: 'released' });
    // 模拟此后该批又有其他聚合占用：取消本单不应再动它
    await setLot(db, LOT1, 10, 10);
    await sales.cancelOrder(order.id);
    expect(await db.findLot(LOT1)).toMatchObject({ availableQty: 10, reservedQty: 10, totalQty: 20 });
  });
});

describe('占用明细：拣货 batchCode 与查询接口', () => {
  it('拣货优先取占用明细批次（多批 / 连接），旧单回落第一批', async () => {
    const { db, sales, shipment } = makeEnv();
    await makeTwoLots(db);
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 8 }] });
    await sales.confirmOrder(order.id);
    await payOrderInFull(db, order.id);
    const shp = await shipment.createShipment({ orderId: order.id });
    const picked = await shipment.pickShipment(shp.id);
    expect(picked.lines[0]!.batchCode).toBe('BATCH-001/BATCH-003');

    const legacy = await makeLegacyOrder(db, 'paid', 1);
    const legacyShp = await shipment.createShipment({ orderId: legacy.id });
    const legacyPicked = await shipment.pickShipment(legacyShp.id);
    expect(legacyPicked.lines[0]!.batchCode).toBe('BATCH-001');
  });

  it('按订单 / 按批次列表、404、readonly 有 view 权限', async () => {
    const { db, sales, salesCtrl, purchaseCtrl, financeCtrl, inventoryCtrl, permissions } = makeEnv();
    const lotEast = await makeTwoLots(db);
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 8 }] });

    const byOrder = await salesCtrl.orderReservations(order.id, { page: 1, pageSize: 20 });
    expect(byOrder.total).toBe(2);
    expect(byOrder.items.map((r) => r.batchCode)).toEqual(['BATCH-001', 'BATCH-003']);
    expect(StockReservationPageSchema.safeParse(byOrder).success).toBe(true);

    const byLot = await inventoryCtrl.lotReservations(lotEast.id, { page: 1, pageSize: 20 });
    expect(byLot.total).toBe(1);
    expect(byLot.items[0]).toMatchObject({ orderId: order.id, quantity: 5, location: '华东仓' });

    await expect(salesCtrl.orderReservations(MISSING, { page: 1, pageSize: 20 }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(inventoryCtrl.lotReservations(MISSING, { page: 1, pageSize: 20 }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // 权限口径：两接口挂既有 view 权限点（不新增），readonly 默认含全部 view（除用户/权限管理）
    expect(Reflect.getMetadata(PERMISSION_KEY, SalesController.prototype.orderReservations))
      .toEqual(['sales.orders:view']);
    expect(Reflect.getMetadata(PERMISSION_KEY, InventoryController.prototype.lotReservations))
      .toEqual(['stock.lots:view']);
    const readonlyPerms = await permissions.resolvePermissions(['readonly']);
    expect(readonlyPerms).toContain('sales.orders:view');
    expect(readonlyPerms).toContain('stock.lots:view');
  });
});
