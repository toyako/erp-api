import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CreditService } from "../src/application/credit.service"
import { DashboardService } from "../src/application/dashboard.service"
import { PaymentVoucherService } from "../src/application/payment-voucher.service"
import { PurchaseService } from "../src/application/purchase.service"
import { RmaService } from "../src/application/rma.service"
import { SalesService } from "../src/application/sales.service"
import { TENANT_ID } from "../src/domain/tenant"
import { addDays, todayInTimezone } from "../src/domain/timezone"
import { StocktakeService } from "../src/application/stocktake.service"
import { TransferService } from "../src/application/transfer.service"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"
import { payOrderInFull } from "./finance-helpers"

function makeDashboard() {
  const db = new InMemoryDatabase()
  const sales = new SalesService(db)
  const purchase = new PurchaseService(db)
  return { db, sales, purchase, dashboard: new DashboardService(db) }
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
  if (!sku) throw new Error("演示数据缺少 SKU")
  return sku
}

async function secondSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[1]
  if (!sku) throw new Error("演示数据缺少第二个 SKU")
  return sku
}

/** 5 张订单：fulfilled / confirmed / draft / paid / cancelled 各一 */
async function seedOrders(sales: SalesService, db: InMemoryDatabase) {
  const a = await firstSku(db)
  const b = await secondSku(db)
  const fulfilled = await sales.createOrder({ lines: [{ skuId: a.id, quantity: 2 }] })
  await sales.confirmOrder(fulfilled.id)
  await payOrderInFull(db, fulfilled.id)
  await sales.fulfillOrder(fulfilled.id)
  const confirmed = await sales.createOrder({ lines: [{ skuId: b.id, quantity: 1 }] })
  await sales.confirmOrder(confirmed.id)
  const draft = await sales.createOrder({ lines: [{ skuId: a.id, quantity: 1 }] })
  const paid = await sales.createOrder({ lines: [{ skuId: b.id, quantity: 1 }] })
  await sales.confirmOrder(paid.id)
  await payOrderInFull(db, paid.id)
  const cancelled = await sales.createOrder({ lines: [{ skuId: a.id, quantity: 1 }] })
  await sales.cancelOrder(cancelled.id)
  return { fulfilled, confirmed, draft, paid, cancelled }
}

async function seedPurchaseOrders(purchase: PurchaseService, db: InMemoryDatabase) {
  const a = await firstSku(db)
  const b = await secondSku(db)
  await db.saveSupplier({ id: "00000000-0000-4000-8000-000000000501", tenantId: TENANT_ID, code: "SUP-001", name: "测试供应商", rating: 5, enabled: true })
  const supplierId = "00000000-0000-4000-8000-000000000501"
  const draftPo = await purchase.createPurchaseOrder({ supplierId, lines: [{ skuId: a.id, quantity: 1 }] })
  const receivedPo = await purchase.createPurchaseOrder({ supplierId, lines: [{ skuId: b.id, quantity: 1 }] })
  await purchase.submitPurchaseOrder(receivedPo.id)
  await purchase.approvePurchaseOrder(receivedPo.id)
  await purchase.receivePurchaseOrder(receivedPo.id)
  const submittedPo = await purchase.createPurchaseOrder({ supplierId, lines: [{ skuId: a.id, quantity: 1 }] })
  await purchase.submitPurchaseOrder(submittedPo.id)
  // 已入库单走付款单全额核销：确认付款单即自动核销，入库不再自动视为已付
  const payments = new PaymentVoucherService(db)
  const voucher = await payments.createPaymentVoucher({ purchaseOrderId: receivedPo.id, amount: receivedPo.total, method: 'bank' })
  await payments.updatePaymentVoucher(voucher.id, { status: 'confirmed' })
  return { draftPo, receivedPo, submittedPo }
}

describe("DashboardService", () => {
  it("概览求和与排行、趋势、低库存、首个 SKU", async () => {
    const { sales, db, dashboard } = makeDashboard()
    await seedOrders(sales, db)
    const o = await dashboard.getOverview()

    expect(o.salesAmount).toBe(119500)
    expect(o.orderCount).toBe(5)
    expect(o.fulfilledCount).toBe(1)
    expect(o.availableStock).toBe(145)
    expect(o.reservedStock).toBe(3)
    expect(o.warningCount).toBe(0)
    expect(o.statusDist).toHaveLength(5)
    expect(o.statusDist.find((s) => s.status === "draft")?.count).toBe(1)
    expect(o.trend7).toHaveLength(7)
    expect(o.trend7.reduce((n, d) => n + d.amount, 0)).toBe(119500)
    expect(o.trend7[6].amount).toBe(119500)
    expect(o.ranking).toHaveLength(2)
    expect(o.ranking[0]).toMatchObject({ code: "SKU-001", qty: 3 })
    expect(o.ranking[1]).toMatchObject({ code: "SKU-002", qty: 2 })
    expect(o.lowStock.map((l) => l.batchCode)).toEqual(["BATCH-002", "BATCH-001"])
    expect(o.lowStock[0]).toMatchObject({ skuCode: "SKU-002", availableQty: 48 })
    expect(o.firstSku).toMatchObject({ code: "SKU-001" })
  })

  it("报表桶求和、排行金额与环比、周转天数、滞销", async () => {
    const { sales, db, dashboard } = makeDashboard()
    await seedOrders(sales, db)
    const r = await dashboard.getReport("7d")

    expect(r.range).toBe("7d")
    expect(r.buckets).toHaveLength(6)
    expect(r.buckets.reduce((n, b) => n + b.amount, 0)).toBe(119500)
    expect(r.buckets[3].amount).toBe(119500)
    expect(r.ranking).toHaveLength(2)
    expect(r.ranking[0]).toMatchObject({ code: "SKU-002", qty: 2, amount: 59800, change: null })
    expect(r.ranking[1]).toMatchObject({ code: "SKU-001", qty: 3, amount: 59700, change: null })
    expect(r.turnover).toHaveLength(2)
    expect(r.turnover[0]).toMatchObject({ name: "SKU-002 · 专业版", stock: 50, days: 175, pct: 77 })
    expect(r.turnover[1]).toMatchObject({ name: "SKU-001 · 标准版", stock: 98, days: 228.7, pct: 100 })
    expect(r.slow).toEqual([])

    const r30 = await dashboard.getReport("30d")
    expect(r30.buckets.reduce((n, b) => n + b.amount, 0)).toBe(119500)
    const rm = await dashboard.getReport("month")
    expect(rm.buckets.reduce((n, b) => n + b.amount, 0)).toBe(119500)
  })

  it("待办派生、过滤与分页", async () => {
    const { sales, db, dashboard } = makeDashboard()
    const { paid, confirmed, draft } = await seedOrders(sales, db)

    const all = await dashboard.listTodos({ page: 1, pageSize: 20 })
    expect(all.total).toBe(8)
    expect(all.items.slice(0, 6).every((i) => !i.done)).toBe(true)
    expect(all.items.slice(6).every((i) => i.done)).toBe(true)
    expect(all.items.find((i) => i.id === `ship-${paid.id}`)).toMatchObject({ type: "order", cls: "blue", action: "去发货" })
    expect(all.items.find((i) => i.id === `pay-${confirmed.id}`)).toMatchObject({ type: "order", cls: "orange", action: "去收款" })
    expect(all.items.find((i) => i.id === `confirm-${draft.id}`)).toMatchObject({ type: "order", cls: "orange", action: "去确认" })
    // 演示种子里的待审核退货单也有一条待办
    expect(all.items.find((i) => i.type === "rma")).toMatchObject({ typeLabel: "退货", cls: "orange", title: "退货待审核", refNo: "RMA-DEMO-001", done: false, action: "去审核", to: "/erp/sales/rma" })
    // 演示种子里的待提交调拨与待确认盘点各有一条待办（TRF-DEMO-001 为草稿态）
    expect(all.items.find((i) => i.type === "transfer")).toMatchObject({ typeLabel: "调拨", cls: "blue", title: "调拨待提交", refNo: "TRF-DEMO-001", done: false, action: "去提交", to: "/erp/stock/transfer" })
    expect(all.items.find((i) => i.type === "stocktake")).toMatchObject({ typeLabel: "盘点", cls: "orange", title: "盘点待确认", refNo: "STK-DEMO-001", done: false, action: "去确认", to: "/erp/stock/transfer" })

    expect((await dashboard.listTodos({ page: 1, pageSize: 20, type: "order" })).total).toBe(3)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, type: "rma" })).total).toBe(1)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, type: "transfer" })).total).toBe(1)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, type: "stocktake" })).total).toBe(1)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, type: "notice" })).total).toBe(2)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, status: "pending" })).total).toBe(6)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, status: "done" })).total).toBe(2)
    expect((await dashboard.listTodos({ page: 1, pageSize: 20, keyword: "待发货" })).total).toBe(1)

    const p1 = await dashboard.listTodos({ page: 1, pageSize: 2 })
    const p3 = await dashboard.listTodos({ page: 3, pageSize: 2 })
    expect(p1.items).toHaveLength(2)
    expect(p1.total).toBe(8)
    expect(p3.items).toHaveLength(2)
  })

  it("应收应付四数", async () => {
    const { sales, purchase, db, dashboard } = makeDashboard()
    await seedOrders(sales, db)
    await seedPurchaseOrders(purchase, db)
    const f = await dashboard.getFinanceSummary()

    expect(f.receivable).toBe(29900)
    expect(f.payable).toBe(39800)
    expect(f.receivedThisMonth).toBe(69700)
    expect(f.paidThisMonth).toBe(29900)
  })

  it("应收行只含已确认及以上状态，已结清与未核销分开", async () => {
    const { sales, db, dashboard } = makeDashboard()
    const { fulfilled, confirmed, paid } = await seedOrders(sales, db)
    const page = await dashboard.listReceivables({ page: 1, pageSize: 20 })

    expect(page.total).toBe(3)
    const byId = new Map(page.items.map((r) => [r.id, r]))
    expect(byId.get(fulfilled.id)).toMatchObject({ settled: 39800, unsettled: 0 })
    expect(byId.get(confirmed.id)).toMatchObject({ settled: 0, unsettled: 29900 })
    expect(byId.get(paid.id)).toMatchObject({ settled: 29900, unsettled: 0 })
    expect(page.items.every((r) => r.currency === "CNY")).toBe(true)

    const p2 = await dashboard.listReceivables({ page: 2, pageSize: 2 })
    expect(p2.items).toHaveLength(1)
    expect(p2.total).toBe(3)
  })

  it("已退款冲减已收：退货退款后应收行已核销与本月已收按净额算", async () => {
    const { sales, db, dashboard } = makeDashboard()
    const rma = new RmaService(db)
    const { fulfilled } = await seedOrders(sales, db)
    // fulfilled 单：2 × SKU-001（¥199）= ¥39800，已收款已发货；退 1 件，退款 ¥19900
    const created = await rma.createRma({ orderId: fulfilled.id, skuId: (await firstSku(db)).id, quantity: 1, reason: "质量问题" })
    expect(created.refundAmount).toEqual({ amount: 19900, currency: "CNY" })
    await rma.approveRma(created.id)
    await rma.receiveRma(created.id)
    await rma.refundRma(created.id)
    const page = await dashboard.listReceivables({ page: 1, pageSize: 20 })
    const row = page.items.find((r) => r.id === fulfilled.id)!
    expect(row).toMatchObject({ amount: 39800, settled: 19900, unsettled: 0, refunded: 19900 })
    const f = await dashboard.getFinanceSummary()
    expect(f.receivedThisMonth).toBe(49800)
  })

  it("应付行只含草稿/已提交/已审核/部分入库/已入库采购单，已付与未付分开", async () => {
    const { purchase, db, dashboard } = makeDashboard()
    const { draftPo, receivedPo, submittedPo } = await seedPurchaseOrders(purchase, db)
    // 已审核单也在应付行里（预付场景下也是应付），本地另建一单，不动共享种子
    const a = await firstSku(db)
    const approvedPo = await purchase.createPurchaseOrder({ supplierId: "00000000-0000-4000-8000-000000000501", lines: [{ skuId: a.id, quantity: 1 }] })
    await purchase.submitPurchaseOrder(approvedPo.id)
    await purchase.approvePurchaseOrder(approvedPo.id)
    const page = await dashboard.listPayables({ page: 1, pageSize: 20 })

    expect(page.total).toBe(4)
    const byId = new Map(page.items.map((r) => [r.id, r]))
    expect(byId.get(draftPo.id)).toMatchObject({ orderNo: draftPo.orderNo, status: "draft", amount: 19900, settled: 0, unsettled: 19900 })
    expect(byId.get(submittedPo.id)).toMatchObject({ orderNo: submittedPo.orderNo, status: "submitted", amount: 19900, settled: 0, unsettled: 19900 })
    expect(byId.get(approvedPo.id)).toMatchObject({ orderNo: approvedPo.orderNo, status: "approved", amount: 19900, settled: 0, unsettled: 19900 })
    expect(byId.get(receivedPo.id)).toMatchObject({ orderNo: receivedPo.orderNo, status: "received", amount: 29900, settled: 29900, unsettled: 0 })
    const f = await dashboard.getFinanceSummary()
    expect(f.payable).toBe(59700)
    expect(page.items.every((r) => r.currency === "CNY")).toBe(true)

    const p2 = await dashboard.listPayables({ page: 2, pageSize: 2 })
    expect(p2.items).toHaveLength(2)
    expect(p2.total).toBe(4)
  })

  it("历史桥接：单据化之前已付款的旧单无核销记录，仍按已结清算", async () => {
    const { db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    // 直接落库一单 paid 旧单（无收款单、无核销），模拟演示库 SO-20261129-0001；
    // createdAt 写到单据化分界（2026-12-07）之前，桥接口径才认它是旧单
    const sales = new SalesService(db)
    const order = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await sales.confirmOrder(order.id)
    await db.saveOrder({ ...order, status: "paid", createdAt: "2026-11-29T10:00:00.000Z" })
    const page = await dashboard.listReceivables({ page: 1, pageSize: 20 })
    expect(page.items.find((r) => r.id === order.id)).toMatchObject({ settled: 19900, unsettled: 0 })
    const f = await dashboard.getFinanceSummary()
    expect(f.receivable).toBe(0)
    expect(f.receivedThisMonth).toBe(0)
  })

  it("历史桥接：单据化之前已入库的旧采购单无核销记录，仍按已付算；新单入库不再自动视为已付", async () => {
    const { purchase, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    await db.saveSupplier({ id: "00000000-0000-4000-8000-000000000501", tenantId: TENANT_ID, code: "SUP-001", name: "测试供应商", rating: 5, enabled: true })
    // 直接落库一单 received 旧单（无付款单、无核销），模拟演示库 PO-20261129-0001；
    // createdAt 写到单据化分界（2026-12-07）之前，桥接口径才认它是旧单
    const legacy = await purchase.createPurchaseOrder({ supplierId: "00000000-0000-4000-8000-000000000501", lines: [{ skuId: sku.id, quantity: 1 }] })
    await db.savePurchaseOrder({ ...legacy, status: "received", createdAt: "2026-11-29T10:00:00.000Z" })
    // 新单走正常流程入库，无付款单
    const fresh = await purchase.createPurchaseOrder({ supplierId: "00000000-0000-4000-8000-000000000501", lines: [{ skuId: sku.id, quantity: 1 }] })
    await purchase.submitPurchaseOrder(fresh.id)
    await purchase.approvePurchaseOrder(fresh.id)
    await purchase.receivePurchaseOrder(fresh.id)
    const page = await dashboard.listPayables({ page: 1, pageSize: 20 })
    const byId = new Map(page.items.map((r) => [r.id, r]))
    expect(byId.get(legacy.id)).toMatchObject({ status: "received", settled: 19900, unsettled: 0 })
    expect(byId.get(fresh.id)).toMatchObject({ status: "received", settled: 0, unsettled: 19900 })
    const f = await dashboard.getFinanceSummary()
    expect(f.payable).toBe(19900)
    expect(f.paidThisMonth).toBe(0)
  })

  it("采购待办：已提交进“待审核”，已审核/部分入库进“待入库”，草稿与已入库不进", async () => {
    const { purchase, db, dashboard } = makeDashboard()
    const { draftPo, receivedPo, submittedPo } = await seedPurchaseOrders(purchase, db)

    const all = await dashboard.listTodos({ page: 1, pageSize: 20, type: "purchase" })
    expect(all.total).toBe(1)
    expect(all.items[0]).toMatchObject({ type: "purchase", typeLabel: "采购", title: "采购单待审核", refNo: submittedPo.orderNo, done: false, action: "去审核", to: "/erp/purchase/orders" })

    const pending = await dashboard.listTodos({ page: 1, pageSize: 20, status: "pending" })
    // 单号防撞：三单同一毫秒建，orderNo 仍必不重（doc-no 进程内同毫秒去重），按单号与待办 id 双断言
    const purchaseIds = pending.items.filter((i) => i.type === "purchase").map((i) => i.id)
    expect(purchaseIds).toEqual([`po-review-${submittedPo.id}`])
    expect(purchaseIds).not.toContain(`po-${draftPo.id}`)
    expect(purchaseIds).not.toContain(`po-${receivedPo.id}`)
    const purchaseRefNos = pending.items.filter((i) => i.type === "purchase").map((i) => i.refNo)
    expect(purchaseRefNos).toEqual([submittedPo.orderNo])
    expect(purchaseRefNos).not.toContain(draftPo.orderNo)
    expect(purchaseRefNos).not.toContain(receivedPo.orderNo)
    expect(new Set([draftPo.orderNo, receivedPo.orderNo, submittedPo.orderNo]).size).toBe(3)

    // 已审核的单进“待入库”待办
    await purchase.approvePurchaseOrder(submittedPo.id)
    const afterApprove = await dashboard.listTodos({ page: 1, pageSize: 20, type: "purchase" })
    expect(afterApprove.total).toBe(1)
    expect(afterApprove.items[0]).toMatchObject({ title: "采购单待入库", action: "去入库" })
  })

  it("最近活动取前 5 单", async () => {
    const { sales, db, dashboard } = makeDashboard()
    const { fulfilled } = await seedOrders(sales, db)
    const logs = await dashboard.getRecentActivity()

    expect(logs).toHaveLength(5)
    expect(logs.every((l) => l.text.startsWith("创建销售订单 SO-"))).toBe(true)
    expect(logs.find((l) => l.text === `创建销售订单 ${fulfilled.orderNo}`)).toBeDefined()
  })

  it("流水派生：履约出库、未履约占用、取消跳过，过滤与分页", async () => {
    const { sales, db, dashboard } = makeDashboard()
    await seedOrders(sales, db)

    const all = await dashboard.listMovements({ page: 1, pageSize: 20 })
    expect(all.total).toBe(4)
    const outbound = all.items.filter((r) => r.type === "outbound")
    expect(outbound).toHaveLength(1)
    expect(outbound[0]).toMatchObject({ batch: "BATCH-001", skuName: "SKU-001 · 标准版", delta: -2 })
    expect(all.items.filter((r) => r.type === "reserve")).toHaveLength(3)

    expect((await dashboard.listMovements({ page: 1, pageSize: 20, type: "outbound" })).total).toBe(1)
    expect((await dashboard.listMovements({ page: 1, pageSize: 20, keyword: "BATCH-002" })).total).toBe(2)
    const p2 = await dashboard.listMovements({ page: 2, pageSize: 3 })
    expect(p2.items).toHaveLength(1)
    expect(p2.total).toBe(4)
  })

  it("流水派生：调拨出库+入库两条、盘点差异一条，零差异不记", async () => {
    const { db, dashboard } = makeDashboard()
    const transfer = new TransferService(db)
    const stocktake = new StocktakeService(db)
    const a = await firstSku(db)

    // 调拨 SKU-001 主仓→华东仓 5 件，走完提交→审核→完成
    const t = await transfer.createTransfer({ skuId: a.id, fromLocation: "主仓", toLocation: "华东仓", quantity: 5 })
    await transfer.submitTransfer(t.id)
    await transfer.approveTransfer(t.id)
    await transfer.completeTransfer(t.id)
    // 盘点 BATCH-002（SKU-002，50 件）实盘 48，确认；再盘一次实盘 48，零差异不记流水
    const lotB = (await db.listLots({ page: 1, pageSize: 20 })).items.find((l) => l.batchCode === "BATCH-002")!
    const s = await stocktake.createStocktake({ lotId: lotB.id, countedQty: 48 })
    await stocktake.confirmStocktake(s.id)
    const s0 = await stocktake.createStocktake({ lotId: lotB.id, countedQty: 48 })
    await stocktake.confirmStocktake(s0.id)

    const all = await dashboard.listMovements({ page: 1, pageSize: 20 })
    expect(all.total).toBe(3)
    const trf = all.items.filter((r) => r.type === "transfer")
    expect(trf).toHaveLength(2)
    expect(trf.find((r) => r.typeLabel === "调拨出库")).toMatchObject({ batch: "BATCH-001", delta: -5, refNo: t.transferNo })
    expect(trf.find((r) => r.typeLabel === "调拨入库")).toMatchObject({ batch: "BATCH-001", delta: 5, refNo: t.transferNo })
    const adj = all.items.filter((r) => r.type === "adjust")
    expect(adj).toHaveLength(1)
    expect(adj[0]).toMatchObject({ batch: "BATCH-002", delta: -2, refNo: s.stocktakeNo })
    expect((await dashboard.listMovements({ page: 1, pageSize: 20, type: "transfer" })).total).toBe(2)
    expect((await dashboard.listMovements({ page: 1, pageSize: 20, type: "adjust" })).total).toBe(1)
  })

  it("卖点卡：账龄总额与账龄页同口径、临期/过期批次数、本月自动凭证数", async () => {
    const { sales, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    const today = todayInTimezone()
    const makeCustomer = async (name: string) => {
      const customer = {
        id: randomUUID(), tenantId: TENANT_ID, code: `CUST-${name}`, name, phone: null,
        level: "regular" as const, enabled: true,
        totalSpent: { amount: 0, currency: "CNY" }, balance: { amount: 0, currency: "CNY" },
        creditLimit: null, createdAt: new Date().toISOString(),
      }
      await db.saveCustomer(customer)
      return customer
    }
    // 客户甲：确认未收款 19900 进账龄；客户乙只有草稿、散客单无客户，都不进账龄名单
    const a = await makeCustomer("甲")
    const b = await makeCustomer("乙")
    const unpaid = await sales.createOrder({ customerId: a.id, lines: [{ skuId: sku.id, quantity: 1 }] })
    await sales.confirmOrder(unpaid.id)
    await sales.createOrder({ customerId: b.id, lines: [{ skuId: sku.id, quantity: 1 }] })
    const walkIn = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await sales.confirmOrder(walkIn.id)
    // 临期一批（+10 天）+ 过期一批（-1 天）；种子两批无期限不计
    for (const [batchCode, expiryDate] of [["BATCH-EXPIRING", addDays(today, 10)], ["BATCH-EXPIRED", addDays(today, -1)]] as const) {
      await db.saveLot({
        id: randomUUID(), tenantId: TENANT_ID, skuId: sku.id, batchCode, location: "主仓",
        availableQty: 5, reservedQty: 0, totalQty: 5, expiryDate,
      })
    }
    // 收款确认 + 履约各生成一张本月自动凭证
    const paid = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await sales.confirmOrder(paid.id)
    await payOrderInFull(db, paid.id)
    await sales.fulfillOrder(paid.id)
    // 手工 / 红冲 / 已作废自动 / 上月自动凭证都不计入本月自动凭证数
    const money = (amount: number) => ({ amount, currency: "CNY" })
    const lastMonth = addDays(`${today.slice(0, 7)}-01`, -1)
    const extras = [
      { sourceType: "manual", status: "posted", voucherDate: today },
      { sourceType: "reversal", status: "posted", voucherDate: today },
      { sourceType: "receipt_voucher", status: "voided", voucherDate: today },
      { sourceType: "receipt_voucher", status: "posted", voucherDate: lastMonth },
    ] as const
    for (const [i, extra] of extras.entries()) {
      await db.saveVoucher({
        id: randomUUID(), tenantId: TENANT_ID, voucherNo: `记-TEST-${i}`, summary: "卖点卡过滤样本",
        sourceId: null, sourceNo: null, sourceEvent: null, lines: [],
        totalDebit: money(0), totalCredit: money(0), maker: "test", approver: null, poster: null,
        reversalOfId: null, reversedById: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra,
      })
    }

    const o = await dashboard.getOverview()
    expect(o.receivableAgingTotal).toBe(19900)
    expect(o.agingCustomerCount).toBe(1)
    // 与账龄页逐行求和一致，卡片点进去对得上
    const aging = await new CreditService(db).listReceivableAging({ page: 1, pageSize: 200 })
    expect(aging.items.reduce((n, r) => n + r.receivableTotal.amount, 0)).toBe(o.receivableAgingTotal)
    expect(aging.total).toBe(o.agingCustomerCount)
    expect(o.expiringLotCount).toBe(1)
    expect(o.expiredLotCount).toBe(1)
    expect(o.autoVouchersThisMonth).toBe(2)
  })
})

describe("DashboardService 租户时区（Asia/Shanghai）", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("北京时间 11-21 02:00 的单算 11-21，不算 11-20（UTC 下是 11-20 18:00）", async () => {
    vi.setSystemTime(new Date("2026-11-21T02:00:00+08:00"))
    const { sales, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    const order = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })

    const o = await dashboard.getOverview()
    expect(o.trend7[6]?.date).toBe("2026-11-21")
    expect(o.trend7[6]?.amount).toBe(order.total.amount)
    expect(o.trend7[5]?.date).toBe("2026-11-20")
    expect(o.trend7[5]?.amount).toBe(0)
    expect(o.trend30[29]?.date).toBe("2026-11-21")
    expect(o.trend30[29]?.amount).toBe(order.total.amount)
  })

  it("07:59 与 08:00 边界：07:59（UTC 11-20 23:59）算 11-21，08:00（UTC 11-21 00:00）也算 11-21", async () => {
    vi.setSystemTime(new Date("2026-11-21T07:59:00+08:00"))
    const { sales, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    const before = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    vi.setSystemTime(new Date("2026-11-21T08:00:00+08:00"))
    const at = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })

    const o = await dashboard.getOverview()
    expect(o.trend7[6]?.date).toBe("2026-11-21")
    expect(o.trend7[6]?.amount).toBe(before.total.amount + at.total.amount)
    expect(o.trend7[5]?.amount).toBe(0)
  })

  it("报表 7d：02:00 的单落在最后一桶", async () => {
    vi.setSystemTime(new Date("2026-11-21T02:00:00+08:00"))
    const { sales, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    const order = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })

    const r = await dashboard.getReport("7d")
    expect(r.buckets.reduce((n, b) => n + b.amount, 0)).toBe(order.total.amount)
    expect(r.buckets[3]?.amount).toBe(order.total.amount)
  })

  it("CST 凌晨 01:00：趋势今天是 12-22，month/12m 报表与采购报表都落在当期", async () => {
    vi.setSystemTime(new Date("2026-12-22T01:00:00+08:00"))
    const { sales, purchase, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    const order = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await db.saveSupplier({ id: "00000000-0000-4000-8000-000000000501", tenantId: TENANT_ID, code: "SUP-001", name: "测试供应商", rating: 5, enabled: true })
    const po = await purchase.createPurchaseOrder({ supplierId: "00000000-0000-4000-8000-000000000501", lines: [{ skuId: sku.id, quantity: 1 }] })

    const o = await dashboard.getOverview()
    expect(o.trend7[6]?.date).toBe("2026-12-22")
    expect(o.trend7[6]?.amount).toBe(order.total.amount)
    expect(o.trend7[5]?.date).toBe("2026-12-21")
    expect(o.trend7[5]?.amount).toBe(0)

    const month = await dashboard.getReport("month")
    expect(month.buckets.reduce((n, b) => n + b.amount, 0)).toBe(order.total.amount)
    const year = await dashboard.getReport("12m")
    expect(year.buckets[11]?.label).toBe("2026-12")
    expect(year.buckets[11]?.amount).toBe(order.total.amount)
    const purchaseMonth = await dashboard.getPurchaseReport("month")
    expect(purchaseMonth.buckets.reduce((n, b) => n + b.amount, 0)).toBe(po.total.amount)
  })

  it("财务月汇总：12-01 02:00 已付款的单算 12 月（UTC 下是 11-30）", async () => {
    vi.setSystemTime(new Date("2026-12-01T02:00:00+08:00"))
    const { sales, db, dashboard } = makeDashboard()
    const sku = await firstSku(db)
    const order = await sales.createOrder({ lines: [{ skuId: sku.id, quantity: 1 }] })
    await sales.confirmOrder(order.id)
    await payOrderInFull(db, order.id)

    const f = await dashboard.getFinanceSummary()
    expect(f.receivedThisMonth).toBe(order.total.amount)
  })
})
