import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  AccountingVoucher,
  AuditEvent,
  InventoryLot,
  Sku,
  StockReservation,
  Supplier,
  Warehouse,
} from '@erp/contracts';
import type { DatabasePort } from '../src/domain/ports';
import { TENANT_ID } from '../src/domain/tenant';
import { InMemoryDatabase } from '../src/infrastructure/in-memory.database';

/**
 * DatabasePort 契约测试：同一组断言跑两个适配器，守住「双适配器同口径」。
 * 此前 296 个测试全跑内存适配器，生产真跑的 PrismaDatabase 零覆盖——
 * 两边语义漂移（排序、upsert、事务回滚、过滤）只能靠线上发现。
 *
 * - 内存适配器：恒跑（带种子数据，断言全部写成相对口径：唯一编码搜索、
 *   按 id 查找、total 只断言下界，不假设空库）。
 * - Prisma 适配器：仅当 DATABASE_URL 存在时跑（本地/CI 无库自动 skip）。
 *   写入数据带随机后缀唯一编码，不清理——请指向可丢弃的测试库，
 *   不要指向演示/生产库。
 */
const suffix = randomUUID().slice(0, 8);
const money = (amount: number) => ({ amount, currency: 'CNY' });

function makeSupplier(code: string): Supplier {
  return {
    id: randomUUID(),
    tenantId: TENANT_ID,
    code,
    name: `契约测试供应商-${code}`,
    rating: 4,
    enabled: true,
  };
}

function databasePortContract(name: string, makeDb: () => DatabasePort) {
  describe(`DatabasePort 契约：${name}`, () => {
    it('save/find 往返 + upsert 覆盖 + 查无此人返回 null', async () => {
      const db = makeDb();
      const supplier = makeSupplier(`CT-SUP-${suffix}-A`);
      await db.saveSupplier(supplier);
      expect(await db.findSupplier(supplier.id)).toMatchObject({ code: supplier.code, rating: 4 });

      await db.saveSupplier({ ...supplier, name: '改名后', enabled: false });
      const updated = await db.findSupplier(supplier.id);
      expect(updated).toMatchObject({ name: '改名后', enabled: false });

      expect(await db.findSupplier(randomUUID())).toBeNull();
    });

    it('列表分页形状与 search 过滤', async () => {
      const db = makeDb();
      await db.saveSupplier(makeSupplier(`CT-SUP-${suffix}-B1`));
      await db.saveSupplier(makeSupplier(`CT-SUP-${suffix}-B2`));

      const page = await db.listSuppliers({ page: 1, pageSize: 1, search: `CT-SUP-${suffix}-B` });
      expect(page).toMatchObject({ page: 1, pageSize: 1 });
      expect(page.total).toBe(2);
      expect(page.items).toHaveLength(1);

      const page2 = await db.listSuppliers({ page: 2, pageSize: 1, search: `CT-SUP-${suffix}-B` });
      expect(page2.items).toHaveLength(1);
      expect(page2.items[0].id).not.toBe(page.items[0].id);

      // search 不区分大小写，且匹配 name / contact（不只 code）
      const lower = await db.listSuppliers({ page: 1, pageSize: 10, search: `ct-sup-${suffix}-b` });
      expect(lower.total).toBe(2);
      await db.saveSupplier({ ...makeSupplier(`CT-SUP-${suffix}-C`), contact: `联系人-${suffix}` });
      const byContact = await db.listSuppliers({ page: 1, pageSize: 10, search: `联系人-${suffix}` });
      expect(byContact.total).toBe(1);
      expect(byContact.items[0].code).toBe(`CT-SUP-${suffix}-C`);
      const none = await db.listSuppliers({ page: 1, pageSize: 10, search: `CT-NONE-${suffix}` });
      expect(none.total).toBe(0);
      expect(none.items).toHaveLength(0);
    });

    it('仓库/SKU/批次往返，批次效期与货位可设可清', async () => {
      const db = makeDb();
      const warehouse: Warehouse = {
        id: randomUUID(), tenantId: TENANT_ID,
        code: `CT-WH-${suffix}`, name: '契约测试仓', enabled: true,
      };
      await db.saveWarehouse(warehouse);
      expect(await db.findWarehouseByCode(warehouse.code)).toMatchObject({ id: warehouse.id });

      const sku: Sku = {
        id: randomUUID(), spuId: randomUUID(), code: `CT-SKU-${suffix}`,
        spec: '标准版', unit: '件', enabled: true, cost: money(12000),
      };
      await db.saveSku(sku);
      expect(await db.findSku(sku.id)).toMatchObject({ code: sku.code, cost: money(12000) });

      const lot: InventoryLot = {
        id: randomUUID(), tenantId: TENANT_ID, skuId: sku.id,
        batchCode: `CT-LOT-${suffix}`, location: warehouse.code,
        availableQty: 10, reservedQty: 0, totalQty: 10, expiryDate: null, shelfPosition: null,
      };
      await db.saveLot(lot);
      expect(await db.findLot(lot.id)).toMatchObject({ batchCode: lot.batchCode, expiryDate: null });

      const dated = await db.updateLot(lot.id, { expiryDate: '2027-01-31' });
      expect(dated?.expiryDate).toBe('2027-01-31');
      const cleared = await db.updateLot(lot.id, { expiryDate: null });
      expect(cleared?.expiryDate).toBeNull();
      // 货位可设可清，且只改货位不动效期
      const shelved = await db.updateLot(lot.id, { shelfPosition: { aisle: 2, bay: 5, level: 3 } });
      expect(shelved?.shelfPosition).toEqual({ aisle: 2, bay: 5, level: 3 });
      expect(shelved?.expiryDate).toBeNull();
      const unshelved = await db.updateLot(lot.id, { shelfPosition: null });
      expect(unshelved?.shelfPosition).toBeNull();
      expect(await db.updateLot(randomUUID(), { expiryDate: '2027-01-31' })).toBeNull();
    });

    it('占用记录按订单/批次过滤', async () => {
      const db = makeDb();
      const orderId = randomUUID();
      const lotId = randomUUID();
      const reservation: StockReservation = {
        id: randomUUID(), tenantId: TENANT_ID, orderId, orderNo: `CT-SO-${suffix}`,
        orderLineId: randomUUID(), skuId: randomUUID(), lotId,
        batchCode: `CT-LOT-${suffix}`, location: 'WH001',
        quantity: 3, remainingQty: 3, status: 'active',
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), closedAt: null,
      };
      await db.saveReservation(reservation);

      const byOrder = await db.listReservations({ page: 1, pageSize: 20 }, { orderId });
      expect(byOrder.items.map((r) => r.id)).toContain(reservation.id);
      const byLot = await db.listReservations({ page: 1, pageSize: 20 }, { lotId });
      expect(byLot.items.map((r) => r.id)).toContain(reservation.id);
      const byOther = await db.listReservations({ page: 1, pageSize: 20 }, { orderId: randomUUID() });
      expect(byOther.items.map((r) => r.id)).not.toContain(reservation.id);
    });

    it('审计事件与会计凭证往返 + 过滤', async () => {
      const db = makeDb();
      const event: AuditEvent = {
        id: randomUUID(), tenantId: TENANT_ID, actorId: 'contract-test',
        action: `POST /contract-test-${suffix}`, targetType: 'contract-test',
        targetId: null, payload: { detail: '{}' }, createdAt: new Date().toISOString(),
      };
      await db.saveAuditEvent(event);
      expect(await db.findAuditEvent(event.id)).toMatchObject({ action: event.action });
      const events = await db.listAuditEvents({ page: 1, pageSize: 20, entity: 'contract-test' });
      expect(events.items.map((e) => e.id)).toContain(event.id);

      const now = new Date().toISOString();
      const voucher: AccountingVoucher = {
        id: randomUUID(), tenantId: TENANT_ID, voucherNo: `CT-V-${suffix}`,
        voucherDate: '2026-12-13', summary: '契约测试凭证', sourceType: 'manual',
        sourceId: null, sourceNo: null, sourceEvent: null, status: 'draft',
        lines: [
          { id: randomUUID(), accountCode: '6602', accountName: '管理费用', debit: money(10000), credit: money(0) },
          { id: randomUUID(), accountCode: '1002', accountName: '银行存款', debit: money(0), credit: money(10000) },
        ],
        totalDebit: money(10000), totalCredit: money(10000),
        maker: 'contract-test', approver: null, poster: null,
        reversalOfId: null, reversedById: null, createdAt: now, updatedAt: now,
      };
      await db.saveVoucher(voucher);
      const found = await db.findVoucher(voucher.id);
      expect(found).toMatchObject({ voucherNo: voucher.voucherNo, status: 'draft' });
      expect(found?.lines).toHaveLength(2);
      const drafts = await db.listVouchers(
        { page: 1, pageSize: 50, search: `CT-V-${suffix}` },
        { status: 'draft', sourceType: 'manual' },
      );
      expect(drafts.items.map((v) => v.id)).toContain(voucher.id);
    });

    it('事务：成功提交可见，抛错整体回滚', async () => {
      const db = makeDb();
      const committed = makeSupplier(`CT-SUP-${suffix}-TX-OK`);
      await db.runInTransaction(async (tx) => {
        await tx.saveSupplier(committed);
      });
      expect(await db.findSupplier(committed.id)).not.toBeNull();

      const rolledBack = makeSupplier(`CT-SUP-${suffix}-TX-FAIL`);
      await expect(
        db.runInTransaction(async (tx) => {
          await tx.saveSupplier(rolledBack);
          throw new Error('契约测试故意失败');
        }),
      ).rejects.toThrow('契约测试故意失败');
      expect(await db.findSupplier(rolledBack.id)).toBeNull();
    });
  });
}

databasePortContract('InMemoryDatabase', () => new InMemoryDatabase());

// Prisma 适配器：有 DATABASE_URL 才动态加载（无库环境不碰 @prisma/client）并跑同一组契约；
// 无 DATABASE_URL 时整组 skip——本地与 CI 默认无库，skip 是预期行为不是漏测。
const hasDatabaseUrl = Boolean(process.env.DATABASE_URL);
let prismaClient: InstanceType<typeof import('@prisma/client').PrismaClient> | null = null;
let prismaDb: DatabasePort | null = null;
if (hasDatabaseUrl) {
  const { PrismaClient } = await import('@prisma/client');
  const { PrismaDatabase } = await import('../src/infrastructure/prisma.database');
  prismaClient = new PrismaClient();
  prismaDb = new PrismaDatabase(prismaClient);
}
afterAll(async () => {
  await prismaClient?.$disconnect();
});
describe.skipIf(!hasDatabaseUrl)('PrismaDatabase 契约前置', () => {
  it('DATABASE_URL 已配置，适配器已加载', () => {
    expect(prismaDb).not.toBeNull();
  });
});
if (prismaDb) {
  const db = prismaDb;
  databasePortContract('PrismaDatabase', () => db);
}
