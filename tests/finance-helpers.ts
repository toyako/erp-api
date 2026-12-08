import { ReceiptVoucherService } from '../src/application/receipt-voucher.service';
import { SalesService } from '../src/application/sales.service';
import { InMemoryDatabase } from '../src/infrastructure/in-memory.database';

/**
 * 收付款单据化后的“付全款” helper：旧 payOrder 已删除，测试里凡是需要
 * 一单进入 paid 状态，都走收款单建单 + 确认（确认时自动核销满额推 paid）。
 * 调用方须先把订单 confirmOrder（草稿单确认收款只记钱、不自动核销）。
 */
export async function payOrderInFull(
  db: InMemoryDatabase,
  orderId: string,
  method: 'bank' | 'cash' | 'balance' = 'bank',
) {
  const order = await db.findOrder(orderId);
  if (!order) throw new Error(`订单 ${orderId} 不存在`);
  const receipts = new ReceiptVoucherService(db);
  const voucher = await receipts.createReceiptVoucher({
    orderId: order.id,
    amount: order.total,
    method,
  });
  await receipts.updateReceiptVoucher(voucher.id, { status: 'confirmed' });
  const paid = await db.findOrder(orderId);
  if (!paid) throw new Error(`订单 ${orderId} 不存在`);
  return paid;
}

/** 建单→确认→付全款，走完一单已付款订单（未履约）；与旧 paidOrder helper 同口径 */
export async function paidOrder(
  db: InMemoryDatabase,
  sales: SalesService,
  skuId: string,
  quantity: number,
  customerId?: string,
) {
  const order = await sales.createOrder({
    lines: [{ skuId, quantity }],
    ...(customerId ? { customerId } : {}),
  });
  await sales.confirmOrder(order.id);
  return payOrderInFull(db, order.id);
}

/** 建单→确认→付全款→履约，走完一单已发货订单 */
export async function fulfilledOrder(
  db: InMemoryDatabase,
  sales: SalesService,
  skuId: string,
  quantity: number,
) {
  const order = await paidOrder(db, sales, skuId, quantity);
  return sales.fulfillOrder(order.id);
}
