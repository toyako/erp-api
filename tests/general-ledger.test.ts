import { randomUUID } from "node:crypto"
import { CreateVoucherRequestSchema, type AccountingVoucher } from "@erp/contracts"
import { describe, expect, it } from "vitest"
import { AccountingService } from "../src/application/accounting.service"
import { ApprovalRuleService } from "../src/application/approval-rule.service"
import { ApprovalService } from "../src/application/approval.service"
import { CustomerService } from "../src/application/customer.service"
import { PaymentVoucherService } from "../src/application/payment-voucher.service"
import { PurchaseService } from "../src/application/purchase.service"
import { ReceiptVoucherService } from "../src/application/receipt-voucher.service"
import { RmaService } from "../src/application/rma.service"
import { SalesService } from "../src/application/sales.service"
import { TENANT_ID } from "../src/domain/tenant"
import { ShipmentService } from "../src/application/shipment.service"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { payOrderInFull } from "./finance-helpers"

// 种子：SKU-001 售价 ¥199（19900 分）、成本 ¥120（12000 分）
const SKU1 = "00000000-0000-4000-8000-000000000101"

function makeServices() {
  const db = new InMemoryDatabase()
  return {
    db,
    sales: new SalesService(db),
    receipts: new ReceiptVoucherService(db),
    payments: new PaymentVoucherService(db),
    purchase: new PurchaseService(db),
    customers: new CustomerService(db),
    rma: new RmaService(db),
    shipment: new ShipmentService(db),
    ledger: new AccountingService(db),
  }
}

/** 分录行转 { 科目编码: [借方分, 贷方分] }，断言时一眼看清借贷 */
function lineMap(voucher: AccountingVoucher): Record<string, [number, number]> {
  return Object.fromEntries(
    voucher.lines.map((l) => [l.accountCode, [l.debit.amount, l.credit.amount]]),
  )
}

async function vouchersBySource(
  db: InMemoryDatabase,
  sourceType: AccountingVoucher["sourceType"],
  sourceId: string,
): Promise<AccountingVoucher[]> {
  const page = await db.listVouchers({ page: 1, pageSize: 200 }, { sourceType, sourceId })
  return page.items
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
  const supplier = {
    id: randomUUID(),
    tenantId: TENANT_ID,
    code: "SUP-001",
    name: "测试供应商",
    rating: 5 as const,
    enabled: true,
  }
  await db.saveSupplier(supplier)
  return supplier
}

/** 建采购单并提交审核（金额远低于审批门槛，直达 approved） */
async function approvedPurchaseOrder(
  db: InMemoryDatabase,
  purchase: PurchaseService,
  supplierId: string,
  quantity = 1,
) {
  const order = await purchase.createPurchaseOrder({
    supplierId,
    lines: [{ skuId: SKU1, quantity }],
  })
  await purchase.submitPurchaseOrder(order.id)
  await purchase.approvePurchaseOrder(order.id)
  return order
}

describe("总账凭证：自动生成", () => {
  it("销售履约：借应收 / 贷收入 + 借成本 / 贷库存，借贷平衡、已记账", async () => {
    const { db, sales } = makeServices()
    const order = await confirmedOrder(sales, 2)
    await payOrderInFull(db, order.id)
    await sales.fulfillOrder(order.id)

    const vouchers = await vouchersBySource(db, "sales_order", order.id)
    expect(vouchers).toHaveLength(1)
    const voucher = vouchers[0]!
    expect(voucher.voucherNo).toMatch(/^记-\d{8}-\d{4}$/)
    expect(voucher.status).toBe("posted")
    expect(voucher.maker).toBe("system")
    expect(voucher.summary).toBe(`销售出库 ${order.orderNo}`)
    expect(lineMap(voucher)).toEqual({
      "1122": [39800, 0],
      "5001": [0, 39800],
      "5401": [24000, 0],
      "1405": [0, 24000],
    })
    expect(voucher.totalDebit.amount).toBe(63800)
    expect(voucher.totalCredit.amount).toBe(63800)
  })

  it("发货联动履约只生成一张销售凭证（与独立履约口同一幂等键）", async () => {
    const { db, sales, shipment } = makeServices()
    const order = await confirmedOrder(sales, 1)
    await payOrderInFull(db, order.id)
    const created = await shipment.createShipment({ orderId: order.id })
    await shipment.pickShipment(created.id)
    await shipment.packShipment(created.id)
    await shipment.shipShipment(created.id, { carrier: "顺丰", trackingNo: "SF001" })
    expect((await db.findOrder(order.id))?.status).toBe("fulfilled")
    expect(await vouchersBySource(db, "sales_order", order.id)).toHaveLength(1)
  })

  it("收款确认：自动核销部分贷应收、未核销剩余贷预收；手动核销借预收 / 贷应收", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const order = await confirmedOrder(sales, 1)
    const receipt = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: { amount: 25000, currency: "CNY" },
      method: "bank",
    })
    await receipts.updateReceiptVoucher(receipt.id, { status: "confirmed" })
    const confirmVouchers = await vouchersBySource(db, "receipt_voucher", receipt.id)
    expect(confirmVouchers).toHaveLength(1)
    expect(lineMap(confirmVouchers[0]!)).toEqual({
      "1002": [25000, 0],
      "1122": [0, 19900],
      "2203": [0, 5100],
    })

    // 预收单确认只挂预收，手动核销时才转应收
    const customer = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    const order2 = await confirmedOrder(sales, 1, customer.id)
    const advance = await receipts.createReceiptVoucher({
      customerId: customer.id,
      amount: { amount: 25000, currency: "CNY" },
      method: "cash",
    })
    await receipts.updateReceiptVoucher(advance.id, { status: "confirmed" })
    await receipts.updateReceiptVoucher(advance.id, {
      allocation: { orderId: order2.id, amount: { amount: 19900, currency: "CNY" } },
    })
    const advanceVouchers = await vouchersBySource(db, "receipt_voucher", advance.id)
    expect(advanceVouchers).toHaveLength(2)
    const byEvent = Object.fromEntries(advanceVouchers.map((v) => [v.sourceEvent, v]))
    expect(lineMap(byEvent["confirm"]!)).toEqual({ "1001": [25000, 0], "2203": [0, 25000] })
    const allocateVoucher = advanceVouchers.find((v) => v.sourceEvent?.startsWith("allocate:"))
    expect(allocateVoucher).toBeTruthy()
    expect(lineMap(allocateVoucher!)).toEqual({ "2203": [19900, 0], "1122": [0, 19900] })
  })

  it("客户充值借银行 / 贷预收；余额收款净额合并为借预收 / 贷应收", async () => {
    const { db, sales, receipts, customers } = makeServices()
    const customer = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    await customers.topupCustomer(customer.id, { amount: { amount: 50000, currency: "CNY" } })
    const topupVouchers = await vouchersBySource(db, "customer_topup", customer.id)
    expect(topupVouchers).toHaveLength(1)
    expect(topupVouchers[0]!.sourceNo).toBe("CUST-001")
    expect(lineMap(topupVouchers[0]!)).toEqual({ "1002": [50000, 0], "2203": [0, 50000] })

    const order = await confirmedOrder(sales, 1, customer.id)
    const receipt = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: order.total,
      method: "balance",
    })
    await receipts.updateReceiptVoucher(receipt.id, { status: "confirmed" })
    const receiptVouchers = await vouchersBySource(db, "receipt_voucher", receipt.id)
    expect(receiptVouchers).toHaveLength(1)
    // 借预收全额与贷预收未核销部分（0）净额合并，只剩已核销部分
    expect(lineMap(receiptVouchers[0]!)).toEqual({ "2203": [19900, 0], "1122": [0, 19900] })
  })

  it("付款确认：自动核销部分借应付、未核销剩余借预付；手动核销借应付 / 贷预付", async () => {
    const { db, payments, purchase } = makeServices()
    const supplier = await makeSupplier(db)
    const po = await approvedPurchaseOrder(db, purchase, supplier.id, 1)
    const payment = await payments.createPaymentVoucher({
      purchaseOrderId: po.id,
      amount: { amount: 25000, currency: "CNY" },
      method: "bank",
    })
    await payments.updatePaymentVoucher(payment.id, { status: "confirmed" })
    const confirmVouchers = await vouchersBySource(db, "payment_voucher", payment.id)
    expect(confirmVouchers).toHaveLength(1)
    expect(lineMap(confirmVouchers[0]!)).toEqual({
      "2202": [19900, 0],
      "1123": [5100, 0],
      "1002": [0, 25000],
    })

    const po2 = await approvedPurchaseOrder(db, purchase, supplier.id, 1)
    const advance = await payments.createPaymentVoucher({
      supplierId: supplier.id,
      amount: { amount: 25000, currency: "CNY" },
      method: "cash",
    })
    await payments.updatePaymentVoucher(advance.id, { status: "confirmed" })
    await payments.updatePaymentVoucher(advance.id, {
      allocation: { purchaseOrderId: po2.id, amount: { amount: 19900, currency: "CNY" } },
    })
    const advanceVouchers = await vouchersBySource(db, "payment_voucher", advance.id)
    expect(advanceVouchers).toHaveLength(2)
    const byEvent = Object.fromEntries(advanceVouchers.map((v) => [v.sourceEvent, v]))
    expect(lineMap(byEvent["confirm"]!)).toEqual({ "1123": [25000, 0], "1001": [0, 25000] })
    const allocateVoucher = advanceVouchers.find((v) => v.sourceEvent?.startsWith("allocate:"))
    expect(lineMap(allocateVoucher!)).toEqual({ "2202": [19900, 0], "1123": [0, 19900] })
  })

  it("付款审批通过确认同样生成付款凭证（审批引擎路径）", async () => {
    const { db, payments, purchase } = makeServices()
    const rules = new ApprovalRuleService(db)
    const approvals = new ApprovalService(db)
    await rules.createApprovalRule({
      docType: "payment_voucher",
      thresholdAmount: { amount: 10000, currency: "CNY" },
      enabled: true,
      levels: [{ approverRole: "admin" }],
    })
    const supplier = await makeSupplier(db)
    const po = await approvedPurchaseOrder(db, purchase, supplier.id, 1)
    const payment = await payments.createPaymentVoucher({
      purchaseOrderId: po.id,
      amount: { amount: 25000, currency: "CNY" },
      method: "bank",
    })
    const pending = await payments.updatePaymentVoucher(payment.id, { status: "confirmed" })
    expect(pending.status).toBe("draft")
    expect(await vouchersBySource(db, "payment_voucher", payment.id)).toHaveLength(0)
    const instance = await db.findPendingApprovalInstance("payment_voucher", payment.id)
    await approvals.updateApproval(instance!.id, { username: "admin", roles: ["admin"] }, { status: "approved" })
    const vouchers = await vouchersBySource(db, "payment_voucher", payment.id)
    expect(vouchers).toHaveLength(1)
    expect(lineMap(vouchers[0]!)).toEqual({
      "2202": [19900, 0],
      "1123": [5100, 0],
      "1002": [0, 25000],
    })
  })

  it("采购入库：借库存商品 / 贷应付，金额按本次入库数量 × 采购行单价", async () => {
    const { db, purchase } = makeServices()
    const supplier = await makeSupplier(db)
    const po = await approvedPurchaseOrder(db, purchase, supplier.id, 3)
    const { receipt } = await purchase.receivePurchaseOrder(po.id, {
      lines: [{ skuId: SKU1, quantity: 2 }],
    })
    const vouchers = await vouchersBySource(db, "purchase_receipt", receipt.id)
    expect(vouchers).toHaveLength(1)
    expect(vouchers[0]!.sourceNo).toBe(receipt.receiptNo)
    expect(vouchers[0]!.summary).toBe(`采购入库 ${po.orderNo}`)
    expect(lineMap(vouchers[0]!)).toEqual({ "1405": [39800, 0], "2202": [0, 39800] })
  })

  it("退货收货成本冲回、退货退款收入冲回", async () => {
    const { db, sales, rma } = makeServices()
    const order = await confirmedOrder(sales, 2)
    await payOrderInFull(db, order.id)
    await sales.fulfillOrder(order.id)
    const created = await rma.createRma({
      orderId: order.id,
      skuId: SKU1,
      quantity: 1,
      reason: "质量问题",
    })
    await rma.approveRma(created.id)
    await rma.receiveRma(created.id)
    await rma.refundRma(created.id)

    const vouchers = await vouchersBySource(db, "rma_refund", created.id)
    expect(vouchers).toHaveLength(2)
    const byEvent = Object.fromEntries(vouchers.map((v) => [v.sourceEvent, v]))
    expect(lineMap(byEvent["receive"]!)).toEqual({ "1405": [12000, 0], "5401": [0, 12000] })
    expect(lineMap(byEvent["refund"]!)).toEqual({ "5001": [19900, 0], "1002": [0, 19900] })
  })

  it("幂等：同事件重复调用 postAutoVoucher 只生成一张、返回同一张", async () => {
    const { db, ledger } = makeServices()
    const input = {
      summary: "幂等测试",
      sourceType: "manual" as const,
      sourceId: randomUUID(),
      sourceNo: "TEST-001",
      sourceEvent: "confirm",
      lines: [
        { accountCode: "1002", debit: 10000, credit: 0 },
        { accountCode: "2203", debit: 0, credit: 10000 },
      ],
    }
    const first = await db.runInTransaction((tx) => ledger.postAutoVoucher(tx, input))
    const second = await db.runInTransaction((tx) => ledger.postAutoVoucher(tx, input))
    expect(first).toBeTruthy()
    expect(second?.id).toBe(first?.id)
    expect((await db.listVouchers({ page: 1, pageSize: 200 })).total).toBe(1)
    // 金额为 0 不生成
    const zero = await db.runInTransaction((tx) =>
      ledger.postAutoVoucher(tx, {
        ...input,
        sourceEvent: "zero",
        lines: [
          { accountCode: "1002", debit: 0, credit: 0 },
          { accountCode: "2203", debit: 0, credit: 0 },
        ],
      }),
    )
    expect(zero).toBeNull()
  })
})

describe("总账凭证：作废红冲与存量旧单", () => {
  it("收款作废红冲 confirm + 手动核销凭证，原凭证回填 reversedById、余额表净额归零", async () => {
    const { db, sales, receipts, customers, ledger } = makeServices()
    const customer = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    const order = await confirmedOrder(sales, 1, customer.id)
    const advance = await receipts.createReceiptVoucher({
      customerId: customer.id,
      amount: { amount: 25000, currency: "CNY" },
      method: "bank",
    })
    await receipts.updateReceiptVoucher(advance.id, { status: "confirmed" })
    await receipts.updateReceiptVoucher(advance.id, {
      allocation: { orderId: order.id, amount: { amount: 19900, currency: "CNY" } },
    })
    await receipts.updateReceiptVoucher(advance.id, { status: "voided" })

    const all = (await db.listVouchers({ page: 1, pageSize: 200 })).items
    const originals = all.filter((v) => v.sourceType === "receipt_voucher")
    const reversals = all.filter((v) => v.sourceType === "reversal")
    expect(originals).toHaveLength(2)
    expect(reversals).toHaveLength(2)
    for (const original of originals) {
      expect(original.reversedById).toBeTruthy()
      const reversal = reversals.find((r) => r.id === original.reversedById)!
      expect(reversal.reversalOfId).toBe(original.id)
      expect(reversal.summary).toBe(`红冲 ${original.voucherNo} ${original.summary}`)
      // 反向凭证借贷与原凭证互换
      for (const line of original.lines) {
        const reversed = reversal.lines.find((l) => l.accountCode === line.accountCode)!
        expect(reversed.debit.amount).toBe(line.credit.amount)
        expect(reversed.credit.amount).toBe(line.debit.amount)
      }
    }
    const report = await ledger.accountBalances("all")
    expect(report.balanced).toBe(true)
    for (const row of report.rows) {
      expect(row.closingDebit.amount).toBe(0)
      expect(row.closingCredit.amount).toBe(0)
    }
  })

  it("存量旧单作废无凭证不报错（总账上线前确认的收款单）", async () => {
    const { db, receipts } = makeServices()
    const legacyId = randomUUID()
    await db.saveReceiptVoucher({
      id: legacyId,
      tenantId: TENANT_ID,
      receiptNo: "RC-LEGACY-001",
      amount: { amount: 10000, currency: "CNY" },
      method: "bank",
      status: "confirmed",
      createdAt: "2026-12-01T00:00:00.000Z",
      confirmedAt: "2026-12-01T00:00:00.000Z",
    })
    const voided = await receipts.updateReceiptVoucher(legacyId, { status: "voided" })
    expect(voided.status).toBe("voided")
    expect((await db.listVouchers({ page: 1, pageSize: 200 })).total).toBe(0)
  })
})

describe("总账凭证：手工凭证与红冲守卫", () => {
  it("草稿 -> 审核 -> 记账流转；草稿直接记账、已记账再 PATCH 均拒绝", async () => {
    const { ledger } = makeServices()
    const voucher = await ledger.createVoucher(
      {
        summary: "计提管理费用",
        lines: [
          { accountCode: "6602", debit: { amount: 10000, currency: "CNY" }, credit: { amount: 0, currency: "CNY" } },
          { accountCode: "1002", debit: { amount: 0, currency: "CNY" }, credit: { amount: 10000, currency: "CNY" } },
        ],
      },
      "alice",
    )
    expect(voucher.status).toBe("draft")
    expect(voucher.maker).toBe("alice")
    expect(voucher.sourceType).toBe("manual")
    await expect(ledger.updateVoucher(voucher.id, { status: "posted" }, "bob")).rejects.toMatchObject({
      status: 409,
    })
    const approved = await ledger.updateVoucher(voucher.id, { status: "approved" }, "bob")
    expect(approved.approver).toBe("bob")
    const posted = await ledger.updateVoucher(voucher.id, { status: "posted" }, "carol")
    expect(posted.poster).toBe("carol")
    await expect(ledger.updateVoucher(voucher.id, { status: "voided" }, "bob")).rejects.toMatchObject({
      status: 409,
    })

    // 红冲后不可重复红冲、红冲凭证本身不可再红冲
    const reversal = await ledger.createVoucherReversal(voucher.id, {}, "dave")
    expect(reversal.maker).toBe("dave")
    expect(lineMap(reversal)).toEqual({ "6602": [0, 10000], "1002": [10000, 0] })
    await expect(ledger.createVoucherReversal(voucher.id, {}, "dave")).rejects.toMatchObject({
      status: 409,
    })
    await expect(ledger.createVoucherReversal(reversal.id, {}, "dave")).rejects.toMatchObject({
      code: "VOUCHER_NOT_REVERSIBLE",
      status: 409,
    })
  })

  it("系统自动凭证禁手工红冲 VOUCHER_NOT_REVERSIBLE 并引导作废来源单据；作废收款单自动红冲不受影响", async () => {
    const { db, sales, receipts, ledger } = makeServices()
    const order = await confirmedOrder(sales, 1)
    const receipt = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: order.total,
      method: "bank",
    })
    await receipts.updateReceiptVoucher(receipt.id, { status: "confirmed" })
    const auto = (await vouchersBySource(db, "receipt_voucher", receipt.id))[0]!
    expect(auto.sourceType).toBe("receipt_voucher")

    await expect(ledger.createVoucherReversal(auto.id, {}, "dave")).rejects.toMatchObject({
      code: "VOUCHER_NOT_REVERSIBLE",
      status: 409,
      message: expect.stringContaining("系统凭证"),
    })
    await expect(ledger.createVoucherReversal(auto.id, {}, "dave")).rejects.toMatchObject({
      message: expect.stringContaining("请作废来源单据（如收款单/付款单），凭证会自动红冲"),
    })
    // 被拦后原凭证未被红冲
    expect((await ledger.findVoucher(auto.id)).reversedById).toBeNull()

    // 按引导作废来源单据：自动红冲照常发生
    await receipts.updateReceiptVoucher(receipt.id, { status: "voided" })
    const after = await ledger.findVoucher(auto.id)
    expect(after.reversedById).toBeTruthy()
    const reversal = await ledger.findVoucher(after.reversedById!)
    expect(reversal.sourceType).toBe("reversal")
    expect(reversal.reversalOfId).toBe(auto.id)
  })

  it("不平衡手工凭证创建拒绝（schema 与 service 两层）；未知科目 400", async () => {
    const { ledger } = makeServices()
    const unbalanced = {
      summary: "不平衡",
      lines: [
        { accountCode: "6602", debit: { amount: 10000, currency: "CNY" }, credit: { amount: 0, currency: "CNY" } },
        { accountCode: "1002", debit: { amount: 0, currency: "CNY" }, credit: { amount: 5000, currency: "CNY" } },
      ],
    }
    expect(CreateVoucherRequestSchema.safeParse(unbalanced).success).toBe(false)
    await expect(ledger.createVoucher(unbalanced, "alice")).rejects.toMatchObject({ status: 409 })
    await expect(
      ledger.createVoucher(
        {
          summary: "未知科目",
          lines: [
            { accountCode: "9999", debit: { amount: 10000, currency: "CNY" }, credit: { amount: 0, currency: "CNY" } },
            { accountCode: "1002", debit: { amount: 0, currency: "CNY" }, credit: { amount: 10000, currency: "CNY" } },
          ],
        },
        "alice",
      ),
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe("科目余额表与明细账对数", () => {
  it("完整业务链后应收 / 银行 / 收入余额与业务口径对上，试算平衡", async () => {
    const { db, sales, receipts, payments, purchase, customers, ledger } = makeServices()
    // 客户充值 ¥500：借银行 / 贷预收
    const customer = await customers.createCustomer({ code: "CUST-001", name: "甲" })
    await customers.topupCustomer(customer.id, { amount: { amount: 50000, currency: "CNY" } })
    // 采购 2 件入库并全额付款：库存 +39800、应付先挂后清、银行 -39800
    const supplier = await makeSupplier(db)
    const po = await approvedPurchaseOrder(db, purchase, supplier.id, 2)
    await purchase.receivePurchaseOrder(po.id)
    const payment = await payments.createPaymentVoucher({
      purchaseOrderId: po.id,
      amount: po.total,
      method: "bank",
    })
    await payments.updatePaymentVoucher(payment.id, { status: "confirmed" })
    // 销售 1 件：余额收款（冲预收）后履约确认收入 / 成本
    const order = await confirmedOrder(sales, 1, customer.id)
    const receipt = await receipts.createReceiptVoucher({
      orderId: order.id,
      amount: order.total,
      method: "balance",
    })
    await receipts.updateReceiptVoucher(receipt.id, { status: "confirmed" })
    await sales.fulfillOrder(order.id)

    const report = await ledger.accountBalances("all")
    expect(report.balanced).toBe(true)
    expect(report.totalPeriodDebit.amount).toBe(report.totalPeriodCredit.amount)
    expect(report.rows).toHaveLength(12)
    const row = (code: string) => report.rows.find((r) => r.accountCode === code)!
    // 应收：履约借 19900、余额收款贷 19900，期末 0
    expect(row("1122").closingDebit.amount).toBe(0)
    expect(row("1122").closingCredit.amount).toBe(0)
    // 银行：充值 +50000、付款 -39800，期末借 10200
    expect(row("1002").closingDebit.amount).toBe(10200)
    expect(row("1002").closingCredit.amount).toBe(0)
    // 收入：履约贷 19900
    expect(row("5001").closingCredit.amount).toBe(19900)
    // 预收：充值贷 50000、余额收款借 19900，期末贷 30100（客户余额口径一致）
    expect(row("2203").closingCredit.amount).toBe(30100)
    // 应付已清、库存 39800-12000、成本 12000
    expect(row("2202").closingDebit.amount + row("2202").closingCredit.amount).toBe(0)
    expect(row("1405").closingDebit.amount).toBe(27800)
    expect(row("5401").closingDebit.amount).toBe(12000)

    // 当月期间：期初 0、本期发生与 all 一致；无发生月份全 0；非法期间 400
    const anyVoucher = (await db.listVouchers({ page: 1, pageSize: 1 })).items[0]!
    const month = anyVoucher.voucherDate.slice(0, 7)
    const monthReport = await ledger.accountBalances(month)
    expect(monthReport.rows.find((r) => r.accountCode === "1002")!.openingDebit.amount).toBe(0)
    expect(monthReport.totalPeriodDebit.amount).toBe(report.totalPeriodDebit.amount)
    const emptyReport = await ledger.accountBalances("2000-01")
    expect(emptyReport.totalPeriodDebit.amount).toBe(0)
    expect(emptyReport.balanced).toBe(true)
    await expect(ledger.accountBalances("2026/12")).rejects.toMatchObject({ status: 400 })

    // 明细账：应收两笔滚动到期末 0；科目不存在 404；科目目录含 1122
    const ledgerPage = await ledger.accountLedger("1122", "all", { page: 1, pageSize: 20 })
    expect(ledgerPage.total).toBe(2)
    const last = ledgerPage.items[ledgerPage.items.length - 1]!
    expect(last.balanceDebit.amount).toBe(0)
    expect(last.balanceCredit.amount).toBe(0)
    await expect(
      ledger.accountLedger("9999", "all", { page: 1, pageSize: 20 }),
    ).rejects.toMatchObject({ status: 404 })
    expect(ledger.listAccounts().some((a) => a.code === "1122")).toBe(true)
  })
})
