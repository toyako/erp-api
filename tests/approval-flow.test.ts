import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach } from 'vitest';
import { ApprovalRuleService } from '../src/application/approval-rule.service';
import { ApprovalService, type ApprovalActor } from '../src/application/approval.service';
import { PaymentVoucherService } from '../src/application/payment-voucher.service';
import { PurchaseService } from '../src/application/purchase.service';
import { SalesService } from '../src/application/sales.service';
import { InMemoryDatabase } from '../src/infrastructure/in-memory.database';

/**
 * 审批流扩展：多单据类型（采购单 / 销售订单 / 付款单）+ 多级顺序审批。
 * InMemory 种子：SKU-001 ¥199、库存 100；采购单规则种子 ≥ ¥10,000 一级 admin。
 * 销售 / 付款规则无种子，测试里按需新建（门槛金额单位分）。
 */
const admin: ApprovalActor = { username: 'admin', roles: ['admin'] };
const sales: ApprovalActor = { username: 'sales', roles: ['sales'] };
const viewer: ApprovalActor = { username: 'viewer', roles: ['readonly'] };
const CNY = (amount: number) => ({ amount, currency: 'CNY' });

describe('审批流扩展（多单据 + 多级）', () => {
  let db: InMemoryDatabase;
  let rules: ApprovalRuleService;
  let approvals: ApprovalService;
  let purchase: PurchaseService;
  let salesSvc: SalesService;
  let payments: PaymentVoucherService;

  beforeEach(() => {
    db = new InMemoryDatabase();
    rules = new ApprovalRuleService(db);
    approvals = new ApprovalService(db);
    purchase = new PurchaseService(db);
    salesSvc = new SalesService(db);
    payments = new PaymentVoucherService(db);
  });

  async function firstSku() {
    return (await db.listSkus({ page: 1, pageSize: 20 })).items[0];
  }

  async function makeSupplier() {
    const supplier = {
      id: randomUUID(),
      tenantId: '00000000-0000-4000-8000-000000000001',
      code: `SUP-${randomUUID().slice(0, 8)}`,
      name: '测试供货商',
      rating: 4 as const,
      enabled: true,
    };
    await db.saveSupplier(supplier);
    return supplier;
  }

  async function submittedPo(quantity: number) {
    const supplier = await makeSupplier();
    const sku = await firstSku();
    const order = await purchase.createPurchaseOrder({
      supplierId: supplier.id,
      lines: [{ skuId: sku.id, quantity }],
    });
    await purchase.submitPurchaseOrder(order.id);
    return order;
  }

  async function draftSo(quantity: number) {
    const sku = await firstSku();
    return salesSvc.createOrder({ lines: [{ skuId: sku.id, quantity }] });
  }

  async function pendingInstance(docType: 'purchase_order' | 'sales_order' | 'payment_voucher', docId: string) {
    const instance = await db.findPendingApprovalInstance(docType, docId);
    if (!instance) throw new Error('预期有 pending 审批实例');
    return instance;
  }

  it('销售未命中（无规则）：确认直达 confirmed、无实例', async () => {
    const order = await draftSo(5);
    const confirmed = await salesSvc.confirmOrder(order.id, sales);
    expect(confirmed.status).toBe('confirmed');
    expect(await db.listApprovalInstances({ page: 1, pageSize: 20 })).toMatchObject({ total: 0 });
  });

  it('销售命中多级：一级过仍 draft + pending，二级过才 confirmed，记录落库', async () => {
    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(1000000),
      enabled: true,
      levels: [{ approverRole: 'sales' }, { approverRole: 'admin' }],
    });
    const order = await draftSo(60); // 60 × ¥199 = ¥11,940 ≥ ¥10,000
    const confirming = await salesSvc.confirmOrder(order.id, sales);
    expect(confirming.status).toBe('draft');

    const instance = await pendingInstance('sales_order', order.id);
    expect(instance).toMatchObject({
      docNo: order.orderNo,
      amount: CNY(1194000),
      status: 'pending',
      currentLevel: 1,
      totalLevels: 2,
    });
    // 重复确认不重复建实例
    await salesSvc.confirmOrder(order.id, sales);
    expect((await db.listApprovalInstances({ page: 1, pageSize: 20 })).total).toBe(1);

    const afterL1 = await approvals.updateApproval(instance.id, sales, {
      status: 'approved',
      comment: '一级同意',
    });
    expect(afterL1).toMatchObject({ status: 'pending', currentLevel: 2 });
    expect((await db.findOrder(order.id))?.status).toBe('draft');

    const afterL2 = await approvals.updateApproval(instance.id, admin, { status: 'approved' });
    expect(afterL2).toMatchObject({ status: 'approved', currentLevel: 2 });
    expect(afterL2.decidedAt).toBeTruthy();
    expect((await db.findOrder(order.id))?.status).toBe('confirmed');

    const records = await approvals.listRecords(instance.id, { page: 1, pageSize: 20 });
    expect(records.total).toBe(2);
    expect(records.items[0]).toMatchObject({
      level: 1,
      action: 'approved',
      actorUsername: 'sales',
      actorRoles: ['sales'],
      comment: '一级同意',
    });
    expect(records.items[1]).toMatchObject({
      level: 2,
      action: 'approved',
      actorUsername: 'admin',
      comment: null,
    });
  });

  it('付款未命中（无规则）：确认直达 confirmed', async () => {
    const supplier = await makeSupplier();
    const voucher = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(50000),
      method: 'bank',
    });
    const confirmed = await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }, sales);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedAt).toBeTruthy();
  });

  it('付款命中停 draft；带核销确认 409 且实例已发起；审批通过确认 + 自动核销', async () => {
    await rules.createApprovalRule({
      docType: 'payment_voucher',
      thresholdAmount: CNY(40000),
      enabled: true,
      levels: [{ approverRole: 'admin' }],
    });
    const po = await submittedPo(5); // ¥995，未命中采购规则
    const voucher = await payments.createPaymentVoucher({
      purchaseOrderId: po.id,
      amount: CNY(50000),
      method: 'bank',
    });

    await expect(
      payments.updatePaymentVoucher(
        voucher.id,
        { status: 'confirmed', allocation: { purchaseOrderId: po.id, amount: CNY(50000) } },
        sales,
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      payments.updatePaymentVoucher(
        voucher.id,
        { status: 'confirmed', allocation: { purchaseOrderId: po.id, amount: CNY(50000) } },
        sales,
      ),
    ).rejects.toThrow(/先完成审批再核销/);
    expect((await db.findPaymentVoucher(voucher.id))?.status).toBe('draft');

    const instance = await pendingInstance('payment_voucher', voucher.id);
    await approvals.updateApproval(instance.id, admin, { status: 'approved' });
    const confirmed = await payments.findPaymentVoucher(voucher.id);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedAt).toBeTruthy();
    expect(confirmed.allocatedAmount).toEqual(CNY(50000));
  });

  it('采购多级：经采购审核入口逐级审，未到末级仍 submitted，越级 403', async () => {
    const [seed] = await rules.listApprovalRules();
    await rules.updateApprovalRule(seed.id, {
      levels: [{ approverRole: 'sales' }, { approverRole: 'admin' }],
    });
    const order = await submittedPo(60);
    const instance = await pendingInstance('purchase_order', order.id);
    expect(instance.totalLevels).toBe(2);

    const afterL1 = await purchase.approvePurchaseOrder(order.id, ['sales'], sales, '一级同意');
    expect(afterL1.status).toBe('submitted');
    // sales 不是二级审批人
    await expect(purchase.approvePurchaseOrder(order.id, ['sales'], sales)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    const afterL2 = await purchase.approvePurchaseOrder(order.id, ['admin'], admin);
    expect(afterL2.status).toBe('approved');

    const records = await approvals.listRecords(instance.id, { page: 1, pageSize: 20 });
    expect(records.items.map((r) => [r.level, r.actorUsername, r.comment])).toEqual([
      [1, 'sales', '一级同意'],
      [2, 'admin', null],
    ]);
  });

  it('存量单级 admin 采购规则兼容：sales 403 需管理员审批、admin 通过', async () => {
    const order = await submittedPo(60);
    const instance = await pendingInstance('purchase_order', order.id);
    expect(instance.levels).toEqual([{ approverRole: 'admin' }]);
    await expect(purchase.approvePurchaseOrder(order.id, ['sales'])).rejects.toThrow(/需管理员审批/);
    const approved = await purchase.approvePurchaseOrder(order.id, ['admin']);
    expect(approved.status).toBe('approved');
  });

  it('存量 submitted 单无实例时懒建：sales 403、admin 通过', async () => {
    const supplier = await makeSupplier();
    const sku = await firstSku();
    const order = await purchase.createPurchaseOrder({
      supplierId: supplier.id,
      lines: [{ skuId: sku.id, quantity: 60 }],
    });
    // 模拟扩展上线前已提交的存量单：直接置 submitted，不经 submit（无实例）
    const stored = await db.findPurchaseOrder(order.id);
    stored!.status = 'submitted';
    await db.savePurchaseOrder(stored!);
    expect(await db.findPendingApprovalInstance('purchase_order', order.id)).toBeNull();

    await expect(purchase.approvePurchaseOrder(order.id, ['sales'], sales)).rejects.toMatchObject({
      status: 403,
    });
    expect(await db.findPendingApprovalInstance('purchase_order', order.id)).not.toBeNull();
    const approved = await purchase.approvePurchaseOrder(order.id, ['admin'], admin);
    expect(approved.status).toBe('approved');
  });

  it('驳回终止：采购单 rejected + 原因；非当前级审批人驳回 403', async () => {
    const order = await submittedPo(60);
    await expect(purchase.rejectPurchaseOrder(order.id, '太贵', sales)).rejects.toMatchObject({
      status: 403,
    });
    const rejected = await purchase.rejectPurchaseOrder(order.id, '价格高于市场价', admin);
    expect(rejected.status).toBe('rejected');
    expect(rejected.rejectReason).toBe('价格高于市场价');
    const instances = await db.listApprovalInstances(
      { page: 1, pageSize: 20 },
      { docType: 'purchase_order', docId: order.id },
    );
    expect(instances.items[0]).toMatchObject({ status: 'rejected' });
    const records = await approvals.listRecords(instances.items[0].id, { page: 1, pageSize: 20 });
    expect(records.items[0]).toMatchObject({ action: 'rejected', comment: '价格高于市场价' });
  });

  it('驳回后销售 / 付款保持 draft，可重新发起新实例并通过', async () => {
    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ approverRole: 'admin' }],
    });
    const order = await draftSo(5);
    await salesSvc.confirmOrder(order.id, sales);
    const first = await pendingInstance('sales_order', order.id);
    await approvals.updateApproval(first.id, admin, { status: 'rejected', comment: '折扣太高' });
    expect((await db.findOrder(order.id))?.status).toBe('draft');

    await salesSvc.confirmOrder(order.id, sales);
    const second = await pendingInstance('sales_order', order.id);
    expect(second.id).not.toBe(first.id);
    await approvals.updateApproval(second.id, admin, { status: 'approved' });
    expect((await db.findOrder(order.id))?.status).toBe('confirmed');

    await rules.createApprovalRule({
      docType: 'payment_voucher',
      thresholdAmount: CNY(10000),
      enabled: true,
    });
    const supplier = await makeSupplier();
    const voucher = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(50000),
      method: 'cash',
    });
    const confirming = await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }, sales);
    expect(confirming.status).toBe('draft');
    const pyInstance = await pendingInstance('payment_voucher', voucher.id);
    await approvals.updateApproval(pyInstance.id, admin, { status: 'rejected', comment: '先别付' });
    expect((await db.findPaymentVoucher(voucher.id))?.status).toBe('draft');
    await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }, sales);
    const pySecond = await pendingInstance('payment_voucher', voucher.id);
    expect(pySecond.id).not.toBe(pyInstance.id);
  });

  it('非当前级审批人 403；admin 恒可审（能审 sales 一级，有意裁决）', async () => {
    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ approverRole: 'sales' }, { approverRole: 'admin' }],
    });
    const order = await draftSo(5);
    await salesSvc.confirmOrder(order.id, sales);
    const instance = await pendingInstance('sales_order', order.id);
    await expect(approvals.updateApproval(instance.id, viewer, { status: 'approved' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    const after = await approvals.updateApproval(instance.id, admin, { status: 'approved' });
    expect(after).toMatchObject({ status: 'pending', currentLevel: 2 });
  });

  it('权限点级审批：无权限 403、有权限通过；角色 + 权限须同时满足', async () => {
    await rules.createApprovalRule({
      docType: 'payment_voucher',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ permission: 'finance.payments:edit' }],
    });
    const supplier = await makeSupplier();
    const voucher = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(50000),
      method: 'bank',
    });
    await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }, sales);
    const instance = await pendingInstance('payment_voucher', voucher.id);
    // readonly 只有 finance.payments:view，没有 edit
    await expect(approvals.updateApproval(instance.id, viewer, { status: 'approved' })).rejects.toThrow(
      /finance\.payments:edit/,
    );
    // sales 默认有 finance.payments:edit
    const after = await approvals.updateApproval(instance.id, sales, { status: 'approved' });
    expect(after.status).toBe('approved');
    expect((await db.findPaymentVoucher(voucher.id))?.status).toBe('confirmed');

    // 角色 + 权限同时指定：sales 角色对了但没有 system.users:view，仍 403
    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ approverRole: 'sales', permission: 'system.users:view' }],
    });
    const order = await draftSo(5);
    await salesSvc.confirmOrder(order.id, sales);
    const soInstance = await pendingInstance('sales_order', order.id);
    await expect(approvals.updateApproval(soInstance.id, sales, { status: 'approved' })).rejects.toMatchObject({
      status: 403,
    });
  });

  it('取消 / 作废单据：pending 实例置 cancelled', async () => {
    const po = await submittedPo(60);
    await purchase.cancelPurchaseOrder(po.id);
    const poInstances = await db.listApprovalInstances(
      { page: 1, pageSize: 20 },
      { docType: 'purchase_order', docId: po.id },
    );
    expect(poInstances.items[0]).toMatchObject({ status: 'cancelled', decidedAt: null });

    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(10000),
      enabled: true,
    });
    const so = await draftSo(5);
    await salesSvc.confirmOrder(so.id, sales);
    await salesSvc.cancelOrder(so.id);
    const soInstances = await db.listApprovalInstances(
      { page: 1, pageSize: 20 },
      { docType: 'sales_order', docId: so.id },
    );
    expect(soInstances.items[0]).toMatchObject({ status: 'cancelled' });

    await rules.createApprovalRule({
      docType: 'payment_voucher',
      thresholdAmount: CNY(10000),
      enabled: true,
    });
    const supplier = await makeSupplier();
    const voucher = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(50000),
      method: 'bank',
    });
    await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }, sales);
    await payments.updatePaymentVoucher(voucher.id, { status: 'voided' }, sales);
    const pyInstances = await db.listApprovalInstances(
      { page: 1, pageSize: 20 },
      { docType: 'payment_voucher', docId: voucher.id },
    );
    expect(pyInstances.items[0]).toMatchObject({ status: 'cancelled' });
  });

  it('mine 过滤：只留 pending 且当前账号能审的当前级', async () => {
    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ approverRole: 'sales' }, { approverRole: 'admin' }],
    });
    const so = await draftSo(5);
    await salesSvc.confirmOrder(so.id, sales);
    const po = await submittedPo(60); // 一级 admin

    const salesMine = await approvals.listForActor(sales, { mine: 'true' }, { page: 1, pageSize: 20 });
    expect(salesMine.total).toBe(1);
    expect(salesMine.items[0].docId).toBe(so.id);

    const adminMine = await approvals.listForActor(admin, { mine: 'true' }, { page: 1, pageSize: 20 });
    expect(adminMine.total).toBe(2);

    const viewerMine = await approvals.listForActor(viewer, { mine: 'true' }, { page: 1, pageSize: 20 });
    expect(viewerMine.total).toBe(0);

    const all = await approvals.listForActor(viewer, {}, { page: 1, pageSize: 20 });
    expect(all.total).toBe(2);
    const pendingOnly = await approvals.listForActor(
      viewer,
      { status: 'pending', docType: 'purchase_order' },
      { page: 1, pageSize: 20 },
    );
    expect(pendingOnly.total).toBe(1);
    expect(pendingOnly.items[0].docId).toBe(po.id);
  });

  it('规则 create / update 支持 levels，approverRole 同步最后一级角色', async () => {
    const created = await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ approverRole: 'sales' }, { permission: 'finance.payments:edit' }],
    });
    // 最后一级无角色 → approverRole 兜底 admin
    expect(created.approverRole).toBe('admin');
    expect(created.levels).toHaveLength(2);

    const updated = await rules.updateApprovalRule(created.id, {
      levels: [{ approverRole: 'sales' }],
    });
    expect(updated.approverRole).toBe('sales');
    expect(updated.levels).toEqual([{ approverRole: 'sales' }]);

    const defaulted = await rules.createApprovalRule({
      docType: 'payment_voucher',
      thresholdAmount: CNY(10000),
      enabled: true,
    });
    expect(defaulted.levels).toEqual([{ approverRole: 'admin' }]);
    expect(defaulted.approverRole).toBe('admin');
  });

  it('实例已结束重复审 409；驳回无原因 400；不存在实例 404', async () => {
    const po = await submittedPo(60);
    const instance = await pendingInstance('purchase_order', po.id);
    await expect(approvals.updateApproval(instance.id, admin, { status: 'rejected' })).rejects.toMatchObject({
      status: 400,
    });
    await approvals.updateApproval(instance.id, admin, { status: 'approved' });
    await expect(approvals.updateApproval(instance.id, admin, { status: 'approved' })).rejects.toMatchObject({
      status: 409,
    });
    await expect(approvals.getInstance(randomUUID())).rejects.toMatchObject({ status: 404 });
    await expect(approvals.listRecords(randomUUID(), { page: 1, pageSize: 20 })).rejects.toMatchObject({
      status: 404,
    });
  });
});
