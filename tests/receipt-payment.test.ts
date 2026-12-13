import { CreatePaymentVoucherRequestSchema } from "@erp/contracts"
import { describe, expect, it } from "vitest"
import { CustomerService } from "../src/application/customer.service"
import { DashboardService } from "../src/application/dashboard.service"
import { PaymentVoucherService } from "../src/application/payment-voucher.service"
import { PurchaseService } from "../src/application/purchase.service"
import { ReceiptVoucherService } from "../src/application/receipt-voucher.service"
import { SalesService } from "../src/application/sales.service"
import { TENANT_ID } from "../src/domain/tenant"
import { ShipmentService } from "../src/application/shipment.service"
import { allocatedSum, netDue, remainingDue } from "../src/domain/finance"
import { DomainError } from "../src/domain/ports"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"

const SKU1 = "00000000-0000-4000-8000-000000000101"
const SUPPLIER_ID = "00000000-0000-4000-8000-000000000501"

function makeServices() {
  const db = new InMemoryDatabase()
  return {
    db,
    sales: new SalesService(db),
    receipts: new ReceiptVoucherService(db),
    payments: new PaymentVoucherService(db),
    purchase: new PurchaseService(db),
    customers: new CustomerService(db),
    dashboard: new DashboardService(db),
  }
}

async function confirmedOrder(sales: SalesService, quantity = 1, customerId?: string) {
  const order = await sales.createOrder({
    lines: [{ skuId: SKU1, quantity }],
    ...(customerId ? { customerId } : {}),
  })
  await sales.confirmOrder(order.id)
  return order
}

async function makeSupplier(db: InMemoryDatabase) {
  await db.saveSupplier({ id: SUPPLIER_ID, tenantId: TENANT_ID, code: "SUP-001", name: "测试供应商", rating: 5, enabled: true })
  return SUPPLIER_ID
}

describe("ReceiptVoucherService", () => {
  it("建单：单号 RC- 开头；挂单取订单客户；预收无订单须挂客户；币种不一致 400；订单不存在 404", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const c = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    const order = await confirmedOrder(sales, 1, c.id)

    const voucher = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "bank" })
    expect(voucher.receiptNo).toMatch(/^RC-\d{8}-\d{4}$/)
    expect(voucher.status).toBe("draft")
    expect(voucher.confirmedAt).toBeNull()
    expect(voucher.customerId).toBe(c.id)
    expect(voucher.allocatedAmount).toBeUndefined()

    // 散客订单：customerId 为空也行
    const guest = await confirmedOrder(sales, 1)
    const guestVoucher = await receipts.createReceiptVoucher({ orderId: guest.id, amount: guest.total, method: "cash" })
    expect(guestVoucher.customerId).toBeUndefined()

    await expect(
      receipts.createReceiptVoucher({ amount: { amount: 100, currency: "CNY" }, method: "bank" }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      receipts.createReceiptVoucher({ orderId: "00000000-0000-4000-8000-000000000099", amount: { amount: 100, currency: "CNY" }, method: "bank" }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      receipts.createReceiptVoucher({ orderId: order.id, amount: { amount: 100, currency: "USD" }, method: "bank" }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(db.findOrder(order.id)).resolves.toBeTruthy()
  })

  it("收款单确认后订单变待发货：全额收款自动核销推 paid，派生字段填满", async () => {
    const { db, sales, receipts } = makeServices()
    const order = await confirmedOrder(sales, 1)
    const voucher = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "bank" })
    const confirmed = await receipts.updateReceiptVoucher(voucher.id, { status: "confirmed" })
    expect(confirmed.status).toBe("confirmed")
    expect(confirmed.confirmedAt).not.toBeNull()
    expect(confirmed.allocatedAmount).toEqual({ amount: 19900, currency: "CNY" })
    expect(confirmed.unallocatedAmount).toEqual({ amount: 0, currency: "CNY" })
    expect((await db.findOrder(order.id))?.status).toBe("paid")
  })

  it("部分收款不推进状态：未核销余额留在单据上，补足后才推 paid", async () => {
    const { db, sales, receipts } = makeServices()
    const order = await confirmedOrder(sales, 1)
    const first = await receipts.createReceiptVoucher({ orderId: order.id, amount: { amount: 10000, currency: "CNY" }, method: "bank" })
    const confirmedFirst = await receipts.updateReceiptVoucher(first.id, { status: "confirmed" })
    expect(confirmedFirst.allocatedAmount).toEqual({ amount: 10000, currency: "CNY" })
    expect(confirmedFirst.unallocatedAmount).toEqual({ amount: 0, currency: "CNY" })
    expect((await db.findOrder(order.id))?.status).toBe("confirmed")

    const second = await receipts.createReceiptVoucher({ orderId: order.id, amount: { amount: 9900, currency: "CNY" }, method: "bank" })
    await receipts.updateReceiptVoucher(second.id, { status: "confirmed" })
    expect((await db.findOrder(order.id))?.status).toBe("paid")
  })

  it("超额收款被拒绝：核销超过订单剩余应收、超过单据未核销余额都 409", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const c = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    const order = await confirmedOrder(sales, 1, c.id)
    const order2 = await confirmedOrder(sales, 1, c.id)
    const advance = await receipts.createReceiptVoucher({ customerId: c.id, amount: { amount: 25000, currency: "CNY" }, method: "bank" })
    await receipts.updateReceiptVoucher(advance.id, { status: "confirmed" })

    await expect(
      receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order.id, amount: { amount: 25000, currency: "CNY" } } }),
    ).rejects.toMatchObject({ status: 409 })
    await receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order.id, amount: { amount: 19900, currency: "CNY" } } })
    expect((await db.findOrder(order.id))?.status).toBe("paid")

    await expect(
      receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order2.id, amount: { amount: 5101, currency: "CNY" } } }),
    ).rejects.toMatchObject({ status: 409 })
    await receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order2.id, amount: { amount: 5100, currency: "CNY" } } })
    expect((await db.findOrder(order2.id))?.status).toBe("confirmed")
    expect((await receipts.findReceiptVoucher(advance.id)).unallocatedAmount).toEqual({ amount: 0, currency: "CNY" })
  })

  it("重复确认被拒绝：已确认再确认、作废后再确认、草稿核销都 409；草稿作废无副作用", async () => {
    const { sales, receipts } = makeServices()
    const order = await confirmedOrder(sales, 1)
    const voucher = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "bank" })
    await receipts.updateReceiptVoucher(voucher.id, { status: "confirmed" })
    await expect(receipts.updateReceiptVoucher(voucher.id, { status: "confirmed" })).rejects.toBeInstanceOf(DomainError)

    const draft = await receipts.createReceiptVoucher({ orderId: order.id, amount: { amount: 100, currency: "CNY" }, method: "bank" })
    await expect(
      receipts.updateReceiptVoucher(draft.id, { allocation: { orderId: order.id, amount: { amount: 100, currency: "CNY" } } }),
    ).rejects.toBeInstanceOf(DomainError)
    expect((await receipts.updateReceiptVoucher(draft.id, { status: "voided" })).status).toBe("voided")
    await expect(receipts.updateReceiptVoucher(draft.id, { status: "confirmed" })).rejects.toBeInstanceOf(DomainError)
    await expect(receipts.updateReceiptVoucher(draft.id, { status: "voided" })).rejects.toBeInstanceOf(DomainError)
  })

  it("预收单据核销到订单：无订单建单，确认后多次部分核销到不同订单", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const c = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    const order1 = await confirmedOrder(sales, 1, c.id)
    const order2 = await confirmedOrder(sales, 1, c.id)
    const advance = await receipts.createReceiptVoucher({ customerId: c.id, amount: { amount: 39800, currency: "CNY" }, method: "bank" })
    const confirmed = await receipts.updateReceiptVoucher(advance.id, { status: "confirmed" })
    expect(confirmed.allocatedAmount).toBeUndefined()

    await receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order1.id, amount: { amount: 19900, currency: "CNY" } } })
    expect((await db.findOrder(order1.id))?.status).toBe("paid")
    const done = await receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order2.id, amount: { amount: 19900, currency: "CNY" } } })
    expect((await db.findOrder(order2.id))?.status).toBe("paid")
    expect(done.allocatedAmount).toEqual({ amount: 39800, currency: "CNY" })
    expect(done.unallocatedAmount).toEqual({ amount: 0, currency: "CNY" })
  })

  it("核销客户校验：异客户 / 一边散客核销被拦 ALLOCATION_PARTY_MISMATCH，两边散客与同客户放行，自动核销同口径", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const a = await customers.createCustomer({ code: "CUST-A", name: "甲" })
    const b = await customers.createCustomer({ code: "CUST-B", name: "乙" })
    const orderA = await confirmedOrder(sales, 1, a.id)
    const orderB = await confirmedOrder(sales, 1, b.id)

    // 甲的预收不能核销到乙的订单，引导核对客户；核销到甲自己的订单放行
    const advanceA = await receipts.createReceiptVoucher({ customerId: a.id, amount: { amount: 19900, currency: "CNY" }, method: "bank" })
    await receipts.updateReceiptVoucher(advanceA.id, { status: "confirmed" })
    await expect(
      receipts.updateReceiptVoucher(advanceA.id, { allocation: { orderId: orderB.id, amount: { amount: 19900, currency: "CNY" } } }),
    ).rejects.toMatchObject({
      code: "ALLOCATION_PARTY_MISMATCH",
      status: 409,
      message: expect.stringContaining("请核对客户后再核销"),
    })
    expect((await db.findOrder(orderB.id))?.status).toBe("confirmed")
    await receipts.updateReceiptVoucher(advanceA.id, { allocation: { orderId: orderA.id, amount: { amount: 19900, currency: "CNY" } } })
    expect((await db.findOrder(orderA.id))?.status).toBe("paid")

    // 散客收款单（两边都无客户）可核销到散客订单；核销到有客户的订单视为不一致
    const guestOrder1 = await confirmedOrder(sales, 1)
    const guestOrder2 = await confirmedOrder(sales, 1)
    const guestReceipt = await receipts.createReceiptVoucher({ orderId: guestOrder1.id, amount: { amount: 39800, currency: "CNY" }, method: "bank" })
    await receipts.updateReceiptVoucher(guestReceipt.id, { status: "confirmed" })
    await expect(
      receipts.updateReceiptVoucher(guestReceipt.id, { allocation: { orderId: orderB.id, amount: { amount: 19900, currency: "CNY" } } }),
    ).rejects.toMatchObject({ code: "ALLOCATION_PARTY_MISMATCH", status: 409 })
    await receipts.updateReceiptVoucher(guestReceipt.id, { allocation: { orderId: guestOrder2.id, amount: { amount: 19900, currency: "CNY" } } })
    expect((await db.findOrder(guestOrder2.id))?.status).toBe("paid")

    // 自动核销同口径：收款单挂乙、订单是甲的，确认时整单回滚并引导核对客户
    const orderA2 = await confirmedOrder(sales, 1, a.id)
    const mismatched = await receipts.createReceiptVoucher({ customerId: b.id, orderId: orderA2.id, amount: { amount: 19900, currency: "CNY" }, method: "bank" })
    await expect(
      receipts.updateReceiptVoucher(mismatched.id, { status: "confirmed" }),
    ).rejects.toMatchObject({ code: "ALLOCATION_PARTY_MISMATCH", status: 409 })
    expect((await receipts.findReceiptVoucher(mismatched.id)).status).toBe("draft")
    expect((await db.findOrder(orderA2.id))?.status).toBe("confirmed")
  })

  it("余额收款作废后金额回退：余额还回客户、记 topup 回退流水、核销删除、订单 paid→confirmed", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const c = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    await customers.topupCustomer(c.id, { amount: { amount: 50000, currency: "CNY" } })
    const order = await confirmedOrder(sales, 1, c.id)
    const voucher = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "balance" })
    await receipts.updateReceiptVoucher(voucher.id, { status: "confirmed" })
    expect((await customers.findCustomer(c.id)).balance).toEqual({ amount: 30100, currency: "CNY" })
    expect((await db.findOrder(order.id))?.status).toBe("paid")

    const voided = await receipts.updateReceiptVoucher(voucher.id, { status: "voided" })
    expect(voided.status).toBe("voided")
    expect((await customers.findCustomer(c.id)).balance).toEqual({ amount: 50000, currency: "CNY" })
    const txs = await customers.listBalanceTransactions(c.id, { page: 1, pageSize: 20 })
    expect(txs.total).toBe(3)
    const refund = txs.items.find((t) => t.kind === "topup" && t.amount.amount === 19900)
    expect(refund?.remark).toContain("作废回退")
    expect(refund?.remark).toContain(voucher.receiptNo)
    expect((await db.listAllocations({ page: 1, pageSize: 20 })).total).toBe(0)
    expect((await db.findOrder(order.id))?.status).toBe("confirmed")
  })

  it("作废拒绝：订单已履约或已有发货单时 409；无发货单的已付款单作废回推 confirmed", async () => {
    const { db, sales, receipts } = makeServices()
    const shipment = new ShipmentService(db)

    const withShipment = await confirmedOrder(sales, 1)
    const v1 = await receipts.createReceiptVoucher({ orderId: withShipment.id, amount: withShipment.total, method: "bank" })
    await receipts.updateReceiptVoucher(v1.id, { status: "confirmed" })
    await shipment.createShipment({ orderId: withShipment.id })
    await expect(receipts.updateReceiptVoucher(v1.id, { status: "voided" })).rejects.toMatchObject({ status: 409 })
    expect((await db.findOrder(withShipment.id))?.status).toBe("paid")

    const fulfilled = await confirmedOrder(sales, 1)
    const v2 = await receipts.createReceiptVoucher({ orderId: fulfilled.id, amount: fulfilled.total, method: "bank" })
    await receipts.updateReceiptVoucher(v2.id, { status: "confirmed" })
    await sales.fulfillOrder(fulfilled.id)
    await expect(receipts.updateReceiptVoucher(v2.id, { status: "voided" })).rejects.toMatchObject({ status: 409 })

    const plain = await confirmedOrder(sales, 1)
    const v3 = await receipts.createReceiptVoucher({ orderId: plain.id, amount: plain.total, method: "bank" })
    await receipts.updateReceiptVoucher(v3.id, { status: "confirmed" })
    expect((await db.findOrder(plain.id))?.status).toBe("paid")
    await receipts.updateReceiptVoucher(v3.id, { status: "voided" })
    expect((await db.findOrder(plain.id))?.status).toBe("confirmed")
    expect((await db.listAllocations({ page: 1, pageSize: 20 })).total).toBe(2)
  })
})

describe("PaymentVoucherService", () => {
  it("建单：单号 PY- 开头；挂单取采购单供应商；预付无采购单须挂供应商；balance 被 schema 拒绝", async () => {
    const { db, purchase, payments } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })

    const voucher = await payments.createPaymentVoucher({ purchaseOrderId: po.id, amount: po.total, method: "bank" })
    expect(voucher.paymentNo).toMatch(/^PY-\d{8}-\d{4}$/)
    expect(voucher.status).toBe("draft")
    expect(voucher.confirmedAt).toBeNull()
    expect(voucher.supplierId).toBe(SUPPLIER_ID)

    await expect(
      payments.createPaymentVoucher({ amount: { amount: 100, currency: "CNY" }, method: "bank" }),
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      payments.createPaymentVoucher({ purchaseOrderId: "00000000-0000-4000-8000-000000000099", amount: { amount: 100, currency: "CNY" }, method: "bank" }),
    ).rejects.toMatchObject({ status: 404 })
    expect(
      CreatePaymentVoucherRequestSchema.safeParse({
        supplierId: SUPPLIER_ID,
        amount: { amount: 100, currency: "CNY" },
        method: "balance",
      }).success,
    ).toBe(false)
  })

  it("付款确认后应付结清：自动核销满额，应付行 settled 全额、本月已付计入", async () => {
    const { db, purchase, payments, dashboard } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    await purchase.submitPurchaseOrder(po.id)
    await purchase.approvePurchaseOrder(po.id)
    const voucher = await payments.createPaymentVoucher({ purchaseOrderId: po.id, amount: po.total, method: "bank" })
    const confirmed = await payments.updatePaymentVoucher(voucher.id, { status: "confirmed" })
    expect(confirmed.allocatedAmount).toEqual({ amount: 19900, currency: "CNY" })

    const page = await dashboard.listPayables({ page: 1, pageSize: 20 })
    expect(page.items.find((r) => r.id === po.id)).toMatchObject({ settled: 19900, unsettled: 0 })
    const f = await dashboard.getFinanceSummary()
    expect(f.payable).toBe(0)
    expect(f.paidThisMonth).toBe(19900)
  })

  it("入库不再自动视为已付：无付款单入库，应付仍全额未付", async () => {
    const { db, purchase, payments, dashboard } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    await purchase.submitPurchaseOrder(po.id)
    await purchase.approvePurchaseOrder(po.id)
    await purchase.receivePurchaseOrder(po.id)
    const page = await dashboard.listPayables({ page: 1, pageSize: 20 })
    expect(page.items.find((r) => r.id === po.id)).toMatchObject({ status: "received", settled: 0, unsettled: 19900 })
    const f = await dashboard.getFinanceSummary()
    expect(f.payable).toBe(19900)
    expect(f.paidThisMonth).toBe(0)
    expect((await payments.listPaymentVouchers({ page: 1, pageSize: 20 })).total).toBe(0)
  })

  it("预付单据核销到采购订单：部分付款不结清，超额核销与草稿单核销都 409", async () => {
    const { db, purchase, payments, dashboard } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    await purchase.submitPurchaseOrder(po.id)
    const draftPo = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    const advance = await payments.createPaymentVoucher({ supplierId: SUPPLIER_ID, amount: { amount: 25000, currency: "CNY" }, method: "cash" })
    await payments.updatePaymentVoucher(advance.id, { status: "confirmed" })

    await expect(
      payments.updatePaymentVoucher(advance.id, { allocation: { purchaseOrderId: po.id, amount: { amount: 25000, currency: "CNY" } } }),
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      payments.updatePaymentVoucher(advance.id, { allocation: { purchaseOrderId: draftPo.id, amount: { amount: 100, currency: "CNY" } } }),
    ).rejects.toMatchObject({ status: 409 })
    await payments.updatePaymentVoucher(advance.id, { allocation: { purchaseOrderId: po.id, amount: { amount: 10000, currency: "CNY" } } })
    expect((await dashboard.listPayables({ page: 1, pageSize: 20 })).items.find((r) => r.id === po.id)).toMatchObject({ settled: 10000, unsettled: 9900 })
    await payments.updatePaymentVoucher(advance.id, { allocation: { purchaseOrderId: po.id, amount: { amount: 9900, currency: "CNY" } } })
    expect((await dashboard.listPayables({ page: 1, pageSize: 20 })).items.find((r) => r.id === po.id)).toMatchObject({ settled: 19900, unsettled: 0 })
  })

  it("付款单作废删核销、无订单回推：确认后作废，应付回到未付", async () => {
    const { db, purchase, payments, dashboard } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    await purchase.submitPurchaseOrder(po.id)
    await purchase.approvePurchaseOrder(po.id)
    const voucher = await payments.createPaymentVoucher({ purchaseOrderId: po.id, amount: po.total, method: "bank" })
    await payments.updatePaymentVoucher(voucher.id, { status: "confirmed" })
    expect((await dashboard.listPayables({ page: 1, pageSize: 20 })).items.find((r) => r.id === po.id)).toMatchObject({ settled: 19900, unsettled: 0 })

    const voided = await payments.updatePaymentVoucher(voucher.id, { status: "voided" })
    expect(voided.status).toBe("voided")
    expect((await db.listAllocations({ page: 1, pageSize: 20 })).total).toBe(0)
    expect((await dashboard.listPayables({ page: 1, pageSize: 20 })).items.find((r) => r.id === po.id)).toMatchObject({ settled: 0, unsettled: 19900 })
    expect((await db.findPurchaseOrder(po.id))?.status).toBe("approved")
  })

  it("重复确认被拒绝；草稿核销 409", async () => {
    const { db, purchase, payments } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    await purchase.submitPurchaseOrder(po.id)
    const voucher = await payments.createPaymentVoucher({ purchaseOrderId: po.id, amount: po.total, method: "bank" })
    await expect(
      payments.updatePaymentVoucher(voucher.id, { allocation: { purchaseOrderId: po.id, amount: { amount: 100, currency: "CNY" } } }),
    ).rejects.toBeInstanceOf(DomainError)
    await payments.updatePaymentVoucher(voucher.id, { status: "confirmed" })
    await expect(payments.updatePaymentVoucher(voucher.id, { status: "confirmed" })).rejects.toBeInstanceOf(DomainError)
    expect((await db.findPurchaseOrder(po.id))?.status).toBe("submitted")
  })
})

describe("核销记录嵌套读端点 listAllocations", () => {
  it("收款单：两次核销按 createdAt 升序返回，只含本单记录", async () => {
    const { sales, receipts, customers } = makeServices()
    const c = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    const order1 = await confirmedOrder(sales, 1, c.id)
    const order2 = await confirmedOrder(sales, 1, c.id)
    const advance = await receipts.createReceiptVoucher({ customerId: c.id, amount: { amount: 39800, currency: "CNY" }, method: "bank" })
    await receipts.updateReceiptVoucher(advance.id, { status: "confirmed" })
    await receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order1.id, amount: { amount: 19900, currency: "CNY" } } })
    await receipts.updateReceiptVoucher(advance.id, { allocation: { orderId: order2.id, amount: { amount: 19900, currency: "CNY" } } })

    // 另一张单的核销不应混进来
    const other = await receipts.createReceiptVoucher({ orderId: order1.id, amount: { amount: 100, currency: "CNY" }, method: "bank" })
    await receipts.updateReceiptVoucher(other.id, { status: "confirmed" })

    const page = await receipts.listAllocations(advance.id, { page: 1, pageSize: 20 })
    expect(page.total).toBe(2)
    expect(page.items.map((a) => a.orderId)).toEqual([order1.id, order2.id])
    expect(page.items[0].createdAt <= page.items[1].createdAt).toBe(true)
    expect(page.items[0]).toMatchObject({ docType: "receipt", docId: advance.id, amount: { amount: 19900, currency: "CNY" } })
    expect(page.items[1]).toMatchObject({ docType: "receipt", docId: advance.id, orderId: order2.id })
  })

  it("付款单：有核销返回一条；无核销的草稿单返回空页", async () => {
    const { db, purchase, payments } = makeServices()
    await makeSupplier(db)
    const po = await purchase.createPurchaseOrder({ supplierId: SUPPLIER_ID, lines: [{ skuId: SKU1, quantity: 1 }] })
    await purchase.submitPurchaseOrder(po.id)
    const advance = await payments.createPaymentVoucher({ supplierId: SUPPLIER_ID, amount: { amount: 19900, currency: "CNY" }, method: "cash" })
    await payments.updatePaymentVoucher(advance.id, { status: "confirmed" })
    await payments.updatePaymentVoucher(advance.id, { allocation: { purchaseOrderId: po.id, amount: { amount: 10000, currency: "CNY" } } })

    const page = await payments.listAllocations(advance.id, { page: 1, pageSize: 20 })
    expect(page.total).toBe(1)
    expect(page.items[0]).toMatchObject({ docType: "payment", docId: advance.id, orderId: po.id, amount: { amount: 10000, currency: "CNY" } })

    const draft = await payments.createPaymentVoucher({ supplierId: SUPPLIER_ID, amount: { amount: 100, currency: "CNY" }, method: "cash" })
    const empty = await payments.listAllocations(draft.id, { page: 1, pageSize: 20 })
    expect(empty.total).toBe(0)
    expect(empty.items).toEqual([])
  })

  it("单据不存在时两端都 404", async () => {
    const { receipts, payments } = makeServices()
    const missing = "00000000-0000-4000-8000-000000000099"
    await expect(receipts.listAllocations(missing, { page: 1, pageSize: 20 })).rejects.toMatchObject({ status: 404 })
    await expect(payments.listAllocations(missing, { page: 1, pageSize: 20 })).rejects.toMatchObject({ status: 404 })
  })
})

describe("generatedVoucherNo 响应填充", () => {
  it("收款确认响应带自动凭证号且能在凭证列表查到；详情/列表不带、不落库", async () => {
    const { db, sales, receipts } = makeServices()
    const order = await confirmedOrder(sales, 1)
    const voucher = await receipts.createReceiptVoucher({ orderId: order.id, amount: order.total, method: "bank" })
    expect(voucher.generatedVoucherNo).toBeUndefined()

    const confirmed = await receipts.updateReceiptVoucher(voucher.id, { status: "confirmed" })
    expect(confirmed.generatedVoucherNo).toMatch(/^记-\d{8}-\d{4}$/)
    const found = await db.listVouchers({ page: 1, pageSize: 20, search: confirmed.generatedVoucherNo })
    expect(found.items).toHaveLength(1)
    expect(found.items[0]).toMatchObject({ sourceType: "receipt_voucher", sourceNo: voucher.receiptNo, status: "posted" })

    const detail = await receipts.findReceiptVoucher(voucher.id)
    expect(detail.generatedVoucherNo).toBeUndefined()
    const list = await receipts.listReceiptVouchers({ page: 1, pageSize: 20 })
    expect(list.items.find((v) => v.id === voucher.id)?.generatedVoucherNo).toBeUndefined()
  })
})

describe("核销数学 finance.ts", () => {
  it("netDue / allocatedSum / remainingDue 都是 floor 0 的整数运算", () => {
    expect(netDue(19900, 0)).toBe(19900)
    expect(netDue(19900, 19900)).toBe(0)
    expect(netDue(19900, 25000)).toBe(0)
    expect(allocatedSum([{ amount: { amount: 10000, currency: "CNY" } }, { amount: { amount: 9900, currency: "CNY" } }])).toBe(19900)
    expect(allocatedSum([])).toBe(0)
    expect(remainingDue(19900, 10000)).toBe(9900)
    expect(remainingDue(19900, 19900)).toBe(0)
    expect(remainingDue(19900, 25000)).toBe(0)
  })
})
