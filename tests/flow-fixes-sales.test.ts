import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApprovalRuleService } from '../src/application/approval-rule.service';
import { ApprovalService, type ApprovalActor } from '../src/application/approval.service';
import { CustomerService } from '../src/application/customer.service';
import { PaymentVoucherService } from '../src/application/payment-voucher.service';
import { PurchaseService } from '../src/application/purchase.service';
import { ReceiptVoucherService } from '../src/application/receipt-voucher.service';
import { SalesService } from '../src/application/sales.service';
import { TENANT_ID } from '../src/domain/tenant';
import { InMemoryDatabase } from '../src/infrastructure/in-memory.database';

/**
 * 流程整改 C1（销售 / 付款侧）：
 * 1. 部分收款订单取消拦截 DOCUMENT_NOT_CANCELLABLE；
 * 2. 草稿可编辑（销售改客户 / 行、付款改金额），非草稿拦截引导，
 *    status 与编辑字段同传先编辑后状态流转；审批驳回回 draft 后可改再提交；
 * 3. 订单列表 / 详情派生金额 paidAmount / remainingAmount；
 * 4. 付款核销供应商校验 ALLOCATION_PARTY_MISMATCH（手动 + 自动同口径）。
 * 种子：SKU-001 ¥199 库存 100，SKU-002 ¥299 库存 50。
 */
const SKU1 = '00000000-0000-4000-8000-000000000101';
const SKU2 = '00000000-0000-4000-8000-000000000102';
const CNY = (amount: number) => ({ amount, currency: 'CNY' });
const admin: ApprovalActor = { username: 'admin', roles: ['admin'] };

function makeServices() {
  const db = new InMemoryDatabase();
  return {
    db,
    sales: new SalesService(db),
    receipts: new ReceiptVoucherService(db),
    payments: new PaymentVoucherService(db),
    purchase: new PurchaseService(db),
    customers: new CustomerService(db),
    rules: new ApprovalRuleService(db),
    approvals: new ApprovalService(db),
  };
}

async function makeSupplier(db: InMemoryDatabase, name: string) {
  const supplier = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    code: `SUP-${randomUUID().slice(0, 8)}`,
    name,
    rating: 4 as const,
    enabled: true,
  };
  await db.saveSupplier(supplier);
  return supplier;
}

async function lotOf(db: InMemoryDatabase, skuId: string) {
  return (await db.listLotsBySku(skuId))[0]!;
}

describe('C1-1 部分收款订单取消拦截', () => {
  it('已有收款核销取消抛 DOCUMENT_NOT_CANCELLABLE 并引导先作废收款单；作废后可取消且释放占用', async () => {
    const { db, sales, receipts } = makeServices();
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 2 }] });
    await sales.confirmOrder(order.id);
    const voucher = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: CNY(10000),
      method: 'bank',
    });
    await receipts.updateReceiptVoucher(voucher.id, { status: 'confirmed' });
    expect((await db.findOrder(order.id))?.status).toBe('confirmed'); // 部分收款不推 paid

    await expect(sales.cancelOrder(order.id)).rejects.toMatchObject({
      code: 'DOCUMENT_NOT_CANCELLABLE',
      status: 409,
      message: expect.stringContaining('请先作废收款单'),
    });
    // updateOrder 走 cancelled 同样拦截
    await expect(sales.updateOrder(order.id, { status: 'cancelled' })).rejects.toMatchObject({
      code: 'DOCUMENT_NOT_CANCELLABLE',
    });
    expect((await db.findOrder(order.id))?.status).toBe('confirmed');
    expect((await lotOf(db, SKU1)).reservedQty).toBe(2);

    await receipts.updateReceiptVoucher(voucher.id, { status: 'voided' });
    const cancelled = await sales.cancelOrder(order.id);
    expect(cancelled.status).toBe('cancelled');
    const lot = await lotOf(db, SKU1);
    expect(lot.reservedQty).toBe(0);
    expect(lot.availableQty).toBe(100);
  });

  it('无核销订单取消行为不变（草稿 / 已确认均可取消并释放占用）', async () => {
    const { db, sales } = makeServices();
    const draft = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] });
    expect((await sales.cancelOrder(draft.id)).status).toBe('cancelled');

    const confirmed = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 3 }] });
    await sales.confirmOrder(confirmed.id);
    expect((await sales.updateOrder(confirmed.id, { status: 'cancelled' })).status).toBe(
      'cancelled',
    );
    const lot = await lotOf(db, SKU1);
    expect(lot.reservedQty).toBe(0);
    expect(lot.availableQty).toBe(100);
  });
});

describe('C1-2 草稿可编辑（销售订单）', () => {
  it('草稿改行：重算金额、释放旧占用再占新（换 SKU / 改数量）', async () => {
    const { db, sales } = makeServices();
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 2 }] });
    expect(order.total).toEqual(CNY(39800));

    const edited = await sales.updateOrder(order.id, {
      lines: [{ skuId: SKU2, quantity: 1 }],
    });
    expect(edited.status).toBe('draft');
    expect(edited.total).toEqual(CNY(29900));
    expect(edited.lines).toHaveLength(1);
    expect(edited.lines[0]).toMatchObject({ skuId: SKU2, quantity: 1, unitPrice: CNY(29900) });
    expect((await lotOf(db, SKU1)).reservedQty).toBe(0);
    expect((await lotOf(db, SKU1)).availableQty).toBe(100);
    expect((await lotOf(db, SKU2)).reservedQty).toBe(1);

    const again = await sales.updateOrder(order.id, { lines: [{ skuId: SKU1, quantity: 3 }] });
    expect(again.total).toEqual(CNY(59700));
    expect((await lotOf(db, SKU2)).reservedQty).toBe(0);
    expect((await lotOf(db, SKU1)).reservedQty).toBe(3);
  });

  it('草稿改行库存不足整单回滚：旧行 / 旧占用 / 总额不变', async () => {
    const { db, sales } = makeServices();
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 2 }] });
    await expect(
      sales.updateOrder(order.id, { lines: [{ skuId: SKU2, quantity: 51 }] }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', status: 409 });
    const after = await db.findOrder(order.id);
    expect(after?.total).toEqual(CNY(39800));
    expect(after?.lines[0]).toMatchObject({ skuId: SKU1, quantity: 2 });
    expect((await lotOf(db, SKU1)).reservedQty).toBe(2);
    expect((await lotOf(db, SKU2)).reservedQty).toBe(0);
  });

  it('草稿改客户 / 清除客户；客户不存在 404', async () => {
    const { sales, customers } = makeServices();
    const customer = await customers.createCustomer({ code: 'CUST-E1', name: '编辑客户' });
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] });

    const withCustomer = await sales.updateOrder(order.id, { customerId: customer.id });
    expect(withCustomer.customerId).toBe(customer.id);

    const cleared = await sales.updateOrder(order.id, { customerId: null });
    expect(cleared.customerId ?? null).toBeNull();

    await expect(
      sales.updateOrder(order.id, { customerId: '00000000-0000-4000-8000-000000000099' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('改客户 / 改行重走信用校验：超额度拦截且订单不变', async () => {
    const { db, sales, customers } = makeServices();
    const customer = await customers.createCustomer({
      code: 'CUST-E2',
      name: '额度客户',
      creditLimit: CNY(39800),
    });
    // 散客草稿 ¥597 改挂额度 ¥398 的客户 → 超额
    const guest = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 3 }] });
    await expect(sales.updateOrder(guest.id, { customerId: customer.id })).rejects.toMatchObject({
      code: 'CREDIT_LIMIT_EXCEEDED',
      status: 409,
    });
    expect((await db.findOrder(guest.id))?.customerId ?? null).toBeNull();

    // 挂客户草稿改行到 ¥597 → 超额回滚
    const order = await sales.createOrder({
      customerId: customer.id,
      lines: [{ skuId: SKU1, quantity: 1 }],
    });
    await expect(
      sales.updateOrder(order.id, { lines: [{ skuId: SKU1, quantity: 3 }] }),
    ).rejects.toMatchObject({ code: 'CREDIT_LIMIT_EXCEEDED' });
    const after = await db.findOrder(order.id);
    expect(after?.total).toEqual(CNY(19900));
    expect((await lotOf(db, SKU1)).reservedQty).toBe(4); // guest 3 + 本单 1，改行占用已回滚
  });

  it('非草稿带编辑字段拦截并引导；空 PATCH 400', async () => {
    const { sales } = makeServices();
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] });
    await sales.confirmOrder(order.id);
    await expect(
      sales.updateOrder(order.id, { lines: [{ skuId: SKU1, quantity: 2 }] }),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
      message: expect.stringContaining('仅草稿可改'),
    });
    await expect(sales.updateOrder(order.id, { customerId: null })).rejects.toMatchObject({
      status: 409,
    });
    await expect(sales.updateOrder(order.id, {})).rejects.toMatchObject({ status: 400 });
  });

  it('status 与编辑字段同传：先编辑后状态流转（改行 + 确认按新总额确认；改行 + 取消释放新占用）', async () => {
    const { db, sales } = makeServices();
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] });
    const confirmed = await sales.updateOrder(order.id, {
      status: 'confirmed',
      lines: [{ skuId: SKU1, quantity: 2 }],
    });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.total).toEqual(CNY(39800));
    expect((await lotOf(db, SKU1)).reservedQty).toBe(2);

    const draft = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 1 }] });
    const cancelled = await sales.updateOrder(draft.id, {
      status: 'cancelled',
      lines: [{ skuId: SKU2, quantity: 2 }],
    });
    expect(cancelled.status).toBe('cancelled');
    expect((await lotOf(db, SKU1)).reservedQty).toBe(2); // 只剩已确认单的占用
    expect((await lotOf(db, SKU2)).reservedQty).toBe(0);
  });
});

describe('C1-2 草稿可编辑（付款单）', () => {
  it('草稿改金额；非草稿改金额拦截引导；币种不可改', async () => {
    const { db, payments } = makeServices();
    const supplier = await makeSupplier(db, '付款供应商');
    const voucher = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(50000),
      method: 'bank',
    });
    const edited = await payments.updatePaymentVoucher(voucher.id, { amount: CNY(30000) });
    expect(edited.status).toBe('draft');
    expect(edited.amount).toEqual(CNY(30000));
    expect(edited.allocatedAmount).toBeUndefined(); // 未核销不填派生字段，口径照现有

    await expect(
      payments.updatePaymentVoucher(voucher.id, { amount: { amount: 100, currency: 'USD' } }),
    ).rejects.toMatchObject({ status: 400 });

    await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' });
    await expect(
      payments.updatePaymentVoucher(voucher.id, { amount: CNY(20000) }),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
      status: 409,
      message: expect.stringContaining('仅草稿可改'),
    });
    expect((await db.findPaymentVoucher(voucher.id))?.amount).toEqual(CNY(30000));
  });

  it('amount 与 status confirmed 同传先改后确认（自动核销按新金额）；amount + allocation 拒绝', async () => {
    const { db, payments, purchase } = makeServices();
    const supplier = await makeSupplier(db, '同传供应商');
    const po = await purchase.createPurchaseOrder({
      supplierId: supplier.id,
      lines: [{ skuId: SKU1, quantity: 2 }],
    });
    await purchase.submitPurchaseOrder(po.id);
    const voucher = await payments.createPaymentVoucher({
      purchaseOrderId: po.id,
      amount: po.total,
      method: 'bank',
    });
    const half = Math.floor(po.total.amount / 2);
    const confirmed = await payments.updatePaymentVoucher(voucher.id, {
      amount: CNY(half),
      status: 'confirmed',
    });
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.amount).toEqual(CNY(half));
    expect(confirmed.allocatedAmount).toEqual(CNY(half));

    const advance = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(10000),
      method: 'cash',
    });
    await expect(
      payments.updatePaymentVoucher(advance.id, {
        amount: CNY(8000),
        allocation: { purchaseOrderId: po.id, amount: CNY(8000) },
      }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('先改金额') });
  });
});

describe('C1-2 审批驳回后回 draft 可编辑再提交', () => {
  it('销售驳回保持 draft，改行降到门槛下再确认直达 confirmed', async () => {
    const { db, sales, rules, approvals } = makeServices();
    await rules.createApprovalRule({
      docType: 'sales_order',
      thresholdAmount: CNY(50000),
      enabled: true,
      levels: [{ approverRole: 'admin' }],
    });
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 5 }] });
    await sales.confirmOrder(order.id, admin);
    const instance = await db.findPendingApprovalInstance('sales_order', order.id);
    await approvals.updateApproval(instance!.id, admin, {
      status: 'rejected',
      comment: '数量太多',
    });
    expect((await db.findOrder(order.id))?.status).toBe('draft');

    const edited = await sales.updateOrder(order.id, { lines: [{ skuId: SKU1, quantity: 2 }] });
    expect(edited.total).toEqual(CNY(39800));
    const confirmed = await sales.confirmOrder(order.id, admin);
    expect(confirmed.status).toBe('confirmed');
    expect(await db.findPendingApprovalInstance('sales_order', order.id)).toBeNull();
  });

  it('付款驳回保持 draft，改金额降到门槛下再确认直达 confirmed', async () => {
    const { db, payments, rules, approvals } = makeServices();
    await rules.createApprovalRule({
      docType: 'payment_voucher',
      thresholdAmount: CNY(10000),
      enabled: true,
      levels: [{ approverRole: 'admin' }],
    });
    const supplier = await makeSupplier(db, '驳回供应商');
    const voucher = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: CNY(50000),
      method: 'cash',
    });
    await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }, admin);
    const instance = await db.findPendingApprovalInstance('payment_voucher', voucher.id);
    await approvals.updateApproval(instance!.id, admin, {
      status: 'rejected',
      comment: '先别付这么多',
    });
    expect((await db.findPaymentVoucher(voucher.id))?.status).toBe('draft');

    await payments.updatePaymentVoucher(voucher.id, { amount: CNY(8000) });
    const confirmed = await payments.updatePaymentVoucher(
      voucher.id,
      { status: 'confirmed' },
      admin,
    );
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.amount).toEqual(CNY(8000));
  });
});

describe('C1-3 订单派生金额 paidAmount / remainingAmount', () => {
  it('列表与详情：无核销 0/全额，部分收款填已核销与剩余，全额剩余 0', async () => {
    const { sales, receipts } = makeServices();
    const order = await sales.createOrder({ lines: [{ skuId: SKU1, quantity: 2 }] });

    const draftDetail = await sales.findOrder(order.id);
    expect(draftDetail?.paidAmount).toEqual(CNY(0));
    expect(draftDetail?.remainingAmount).toEqual(CNY(39800));

    await sales.confirmOrder(order.id);
    const first = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: CNY(10000),
      method: 'bank',
    });
    await receipts.updateReceiptVoucher(first.id, { status: 'confirmed' });

    const detail = await sales.findOrder(order.id);
    expect(detail?.paidAmount).toEqual(CNY(10000));
    expect(detail?.remainingAmount).toEqual(CNY(29800));

    const list = await sales.listOrders({ page: 1, pageSize: 20 });
    const listed = list.items.find((o) => o.id === order.id);
    expect(listed?.paidAmount).toEqual(CNY(10000));
    expect(listed?.remainingAmount).toEqual(CNY(29800));

    const second = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: CNY(29800),
      method: 'bank',
    });
    await receipts.updateReceiptVoucher(second.id, { status: 'confirmed' });
    const paidDetail = await sales.findOrder(order.id);
    expect(paidDetail?.status).toBe('paid');
    expect(paidDetail?.paidAmount).toEqual(CNY(39800));
    expect(paidDetail?.remainingAmount).toEqual(CNY(0));

    expect(await sales.findOrder('00000000-0000-4000-8000-000000000099')).toBeNull();
  });
});

describe('C1-4 付款核销供应商校验', () => {
  it('手动核销供应商不一致抛 ALLOCATION_PARTY_MISMATCH；一致可核销', async () => {
    const { db, payments, purchase } = makeServices();
    const supplierA = await makeSupplier(db, '供应商甲');
    const supplierB = await makeSupplier(db, '供应商乙');
    const po = await purchase.createPurchaseOrder({
      supplierId: supplierA.id,
      lines: [{ skuId: SKU1, quantity: 1 }],
    });
    await purchase.submitPurchaseOrder(po.id);

    const wrong = await payments.createPaymentVoucher({
      supplierId: supplierB.id,
      amount: po.total,
      method: 'bank',
    });
    await payments.updatePaymentVoucher(wrong.id, { status: 'confirmed' });
    await expect(
      payments.updatePaymentVoucher(wrong.id, {
        allocation: { purchaseOrderId: po.id, amount: po.total },
      }),
    ).rejects.toMatchObject({
      code: 'ALLOCATION_PARTY_MISMATCH',
      status: 409,
      message: expect.stringContaining('请核对供应商'),
    });

    const right = await payments.createPaymentVoucher({
      supplierId: supplierA.id,
      amount: po.total,
      method: 'bank',
    });
    await payments.updatePaymentVoucher(right.id, { status: 'confirmed' });
    const allocated = await payments.updatePaymentVoucher(right.id, {
      allocation: { purchaseOrderId: po.id, amount: po.total },
    });
    expect(allocated.allocatedAmount).toEqual(po.total);
  });

  it('自动核销供应商不一致拦截确认（挂单供应商写错），付款单保持 draft 无核销', async () => {
    const { db, payments, purchase } = makeServices();
    const supplierA = await makeSupplier(db, '自动甲');
    const supplierB = await makeSupplier(db, '自动乙');
    const po = await purchase.createPurchaseOrder({
      supplierId: supplierA.id,
      lines: [{ skuId: SKU1, quantity: 1 }],
    });
    await purchase.submitPurchaseOrder(po.id);

    const voucher = await payments.createPaymentVoucher({
      purchaseOrderId: po.id,
      supplierId: supplierB.id,
      amount: po.total,
      method: 'bank',
    });
    await expect(
      payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_PARTY_MISMATCH', status: 409 });
    expect((await db.findPaymentVoucher(voucher.id))?.status).toBe('draft');
    const allocations = await db.listAllocations(
      { page: 1, pageSize: 20 },
      { docId: voucher.id, docType: 'payment' },
    );
    expect(allocations.total).toBe(0);
  });
});
