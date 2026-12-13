import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { PurchaseService } from "../src/application/purchase.service"
import { InMemoryDatabase } from "../src/infrastructure/in-memory.database"

function makeService() {
  const db = new InMemoryDatabase()
  return { db, purchase: new PurchaseService(db) }
}

async function firstSku(db: InMemoryDatabase) {
  const sku = (await db.listSkus({ page: 1, pageSize: 20 })).items[0]
  if (!sku) throw new Error("演示数据缺少 SKU")
  return sku
}

async function makeSupplier(db: InMemoryDatabase, name: string) {
  const supplier = {
    id: randomUUID(),
    tenantId: "00000000-0000-4000-8000-000000000001",
    code: `SUP-${name}`,
    name,
    rating: 4 as const,
    enabled: true,
  }
  await db.saveSupplier(supplier)
  return supplier
}

async function draftOrder(db: InMemoryDatabase, purchase: PurchaseService, skuId: string, quantity: number) {
  const supplier = await makeSupplier(db, "测试供货商")
  return purchase.createPurchaseOrder({ supplierId: supplier.id, lines: [{ skuId, quantity }] })
}

describe("PurchaseService 采购深化", () => {
  it("建单初始状态 draft、行 receivedQty 为 0、rejectReason 为 null", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    expect(order.status).toBe("draft")
    expect(order.lines[0]?.receivedQty).toBe(0)
    expect(order.rejectReason).toBeNull()
  })

  it("审核流：draft → submitted → approved；submitted 不能直接入库", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await expect(purchase.receivePurchaseOrder(order.id)).rejects.toThrow(/不允许入库/)
    const approved = await purchase.approvePurchaseOrder(order.id)
    expect(approved.status).toBe("approved")
  })

  it("驳回：空原因 400、原因落库、终态不可再审", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await expect(purchase.rejectPurchaseOrder(order.id, "")).rejects.toThrow(/驳回原因不能为空/)
    await expect(purchase.rejectPurchaseOrder(order.id, "   ")).rejects.toThrow(/驳回原因不能为空/)
    const rejected = await purchase.rejectPurchaseOrder(order.id, "价格高于市场价")
    expect(rejected.status).toBe("rejected")
    expect(rejected.rejectReason).toBe("价格高于市场价")
    await expect(purchase.approvePurchaseOrder(order.id)).rejects.toThrow(/不允许迁移/)
  })

  it("部分入库：先收 2 件变 partially_received、再收 3 件变 received，两次各建一张入库单", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)

    const lotBefore = await db.findLotBySku(sku.id)
    const first = await purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 2 }] })
    expect(first.order.status).toBe("partially_received")
    expect(first.order.lines[0]?.receivedQty).toBe(2)
    expect(first.receipt.receiptNo.startsWith("GRN-")).toBe(true)
    expect(first.receipt.lines).toHaveLength(1)
    expect(first.receipt.lines[0]?.quantity).toBe(2)
    expect(first.receipt.lines[0]?.batchCode).toBe("BATCH-001")
    expect(first.receipt.purchaseOrderId).toBe(order.id)
    const lotMid = await db.findLotBySku(sku.id)
    expect(lotMid?.availableQty).toBe((lotBefore?.availableQty ?? 0) + 2)

    const second = await purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 3 }] })
    expect(second.order.status).toBe("received")
    expect(second.order.lines[0]?.receivedQty).toBe(5)
    expect(second.receipt.receiptNo).not.toBe(first.receipt.receiptNo)
    expect(second.receipt.lines[0]?.quantity).toBe(3)
    const lotAfter = await db.findLotBySku(sku.id)
    expect(lotAfter?.availableQty).toBe((lotBefore?.availableQty ?? 0) + 5)

    const receipts = await purchase.listReceipts({ page: 1, pageSize: 20 }, order.id)
    expect(receipts.total).toBe(2)
  })

  it("部分入库校验：超剩余量 409、行不在单内 400、收满后再次入库 409", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)

    await expect(purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 6 }] })).rejects.toThrow(/超过剩余/)
    await expect(
      purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: randomUUID(), quantity: 1 }] }),
    ).rejects.toThrow(/没有该 SKU/)
    // 同一 SKU 在 body 里出现两次、累计超量也要拦
    await expect(
      purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 3 }, { skuId: sku.id, quantity: 3 }] }),
    ).rejects.toThrow(/超过剩余/)

    await purchase.receivePurchaseOrder(order.id)
    const done = await db.findPurchaseOrder(order.id)
    expect(done?.status).toBe("received")
    await expect(purchase.receivePurchaseOrder(order.id)).rejects.toThrow(/不允许入库/)
  })

  it("整单入库（不传 lines）兼容老行为：一次收满、建一张入库单", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 2)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)
    const result = await purchase.receivePurchaseOrder(order.id)
    expect(result.order.status).toBe("received")
    expect(result.receipt.lines[0]?.quantity).toBe(2)
  })

  it("部分入库取消拦截：有 posted 入库单抛 DOCUMENT_NOT_CANCELLABLE，作废入库单后可取消；无入库取消不变", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)
    const { receipt } = await purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 2 }] })

    await expect(purchase.cancelPurchaseOrder(order.id)).rejects.toMatchObject({
      code: "DOCUMENT_NOT_CANCELLABLE",
      message: expect.stringContaining("采购单已有入库记录，请先作废入库单再取消"),
    })
    expect((await db.findPurchaseOrder(order.id))?.status).toBe("partially_received")

    await purchase.voidGoodsReceipt(receipt.id)
    const cancelled = await purchase.cancelPurchaseOrder(order.id)
    expect(cancelled.status).toBe("cancelled")

    const plain = await draftOrder(db, purchase, sku.id, 1)
    expect((await purchase.cancelPurchaseOrder(plain.id)).status).toBe("cancelled")
  })

  it("驳回回草稿 + 草稿编辑：回草稿保留驳回原因，改供应商/行重算金额，非草稿编辑拦截", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.rejectPurchaseOrder(order.id, "价格高于市场价")

    const back = await purchase.returnPurchaseOrderToDraft(order.id)
    expect(back.status).toBe("draft")
    expect(back.rejectReason).toBe("价格高于市场价")

    const supplier2 = await makeSupplier(db, "新供货商")
    const edited = await purchase.updatePurchaseOrderDraft(order.id, {
      supplierId: supplier2.id,
      lines: [{ skuId: sku.id, quantity: 2 }],
    })
    expect(edited.supplierId).toBe(supplier2.id)
    expect(edited.lines).toHaveLength(1)
    expect(edited.lines[0]?.quantity).toBe(2)
    expect(edited.lines[0]?.receivedQty).toBe(0)
    expect(edited.total.amount).toBe((edited.lines[0]?.unitPrice.amount ?? 0) * 2)
    expect(edited.total.amount).toBeLessThan(order.total.amount)
    expect(edited.rejectReason).toBe("价格高于市场价")

    // 改完可重新提交审核
    await purchase.submitPurchaseOrder(order.id)
    await expect(purchase.updatePurchaseOrderDraft(order.id, { lines: [{ skuId: sku.id, quantity: 1 }] })).rejects.toThrow(
      /仅草稿可编辑/,
    )
    expect((await purchase.approvePurchaseOrder(order.id)).status).toBe("approved")
  })

  it("已驳回带编辑字段直接回草稿并应用编辑，驳回原因保留", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.rejectPurchaseOrder(order.id, "数量太多")
    const edited = await purchase.updatePurchaseOrderDraft(order.id, { lines: [{ skuId: sku.id, quantity: 3 }] })
    expect(edited.status).toBe("draft")
    expect(edited.lines[0]?.quantity).toBe(3)
    expect(edited.rejectReason).toBe("数量太多")
  })

  it("同 SKU 多行建单合并为一行（数量相加、顺序稳定），入库不双倍", async () => {
    const { db, purchase } = makeService()
    const skus = (await db.listSkus({ page: 1, pageSize: 20 })).items
    const skuA = skus[0]!
    const skuB = skus[1]!
    const supplier = await makeSupplier(db, "合并供货商")
    const order = await purchase.createPurchaseOrder({
      supplierId: supplier.id,
      lines: [
        { skuId: skuA.id, quantity: 2 },
        { skuId: skuB.id, quantity: 1 },
        { skuId: skuA.id, quantity: 3 },
      ],
    })
    expect(order.lines).toHaveLength(2)
    expect(order.lines[0]?.skuId).toBe(skuA.id)
    expect(order.lines[0]?.quantity).toBe(5)
    expect(order.lines[1]?.skuId).toBe(skuB.id)
    expect(order.lines[1]?.quantity).toBe(1)

    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)
    const lotBefore = await db.findLotBySku(skuA.id)
    const { order: received, receipt } = await purchase.receivePurchaseOrder(order.id)
    expect(received.status).toBe("received")
    expect(receipt.lines.filter((l) => l.skuId === skuA.id)).toHaveLength(1)
    expect(receipt.lines.find((l) => l.skuId === skuA.id)?.quantity).toBe(5)
    const lotAfter = await db.findLotBySku(skuA.id)
    expect(lotAfter?.availableQty).toBe((lotBefore?.availableQty ?? 0) + 5)
  })

  it("入库单作废：回退批次与 receivedQty、状态回落、凭证红冲，重复作废拦截", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)
    const lotBefore = await db.findLotBySku(sku.id)
    const first = await purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 2 }] })
    const second = await purchase.receivePurchaseOrder(order.id, { lines: [{ skuId: sku.id, quantity: 3 }] })
    expect(second.order.status).toBe("received")

    // 作废第二张：回落 partially_received，库存只回退 3
    const voided = await purchase.voidGoodsReceipt(second.receipt.id)
    expect(voided.status).toBe("voided")
    const mid = await db.findPurchaseOrder(order.id)
    expect(mid?.status).toBe("partially_received")
    expect(mid?.lines[0]?.receivedQty).toBe(2)
    expect((await db.findLotBySku(sku.id))?.availableQty).toBe((lotBefore?.availableQty ?? 0) + 2)

    // 入库自动凭证已红冲（应付随之减少）
    const vouchers = await db.listVouchers(
      { page: 1, pageSize: 50 },
      { sourceType: "purchase_receipt", sourceId: second.receipt.id },
    )
    expect(vouchers.items).toHaveLength(1)
    expect(vouchers.items[0]?.reversedById).toBeTruthy()

    await expect(purchase.voidGoodsReceipt(second.receipt.id)).rejects.toMatchObject({
      code: "RECEIPT_NOT_VOIDABLE",
      message: expect.stringContaining("已作废，不可重复作废"),
    })

    // 再作废第一张：全作废回落 approved，可重新入库
    await purchase.voidGoodsReceipt(first.receipt.id)
    const back = await db.findPurchaseOrder(order.id)
    expect(back?.status).toBe("approved")
    expect(back?.lines[0]?.receivedQty).toBe(0)
    expect((await db.findLotBySku(sku.id))?.availableQty).toBe(lotBefore?.availableQty ?? 0)
    const again = await purchase.receivePurchaseOrder(order.id)
    expect(again.order.status).toBe("received")
  })

  it("入库单作废拦截：批次可用量不足（已被占用）抛 RECEIPT_NOT_VOIDABLE 引导释放占用", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)
    const { receipt } = await purchase.receivePurchaseOrder(order.id)

    // 模拟库存被销售占用/出库：批次可用量降到入库量（5）以下
    const lot = await db.findLotBySku(sku.id)
    lot!.availableQty = 4
    lot!.reservedQty = lot!.totalQty - 4
    await db.saveLot(lot!)

    await expect(purchase.voidGoodsReceipt(receipt.id)).rejects.toMatchObject({
      code: "RECEIPT_NOT_VOIDABLE",
      message: expect.stringContaining("请先释放占用或处理出库"),
    })
    expect((await db.findReceipt(receipt.id))?.status).toBe("posted")
  })

  it("入库单作废拦截：采购单已有付款核销抛 RECEIPT_NOT_VOIDABLE 引导先作废付款单", async () => {
    const { db, purchase } = makeService()
    const sku = await firstSku(db)
    const order = await draftOrder(db, purchase, sku.id, 5)
    await purchase.submitPurchaseOrder(order.id)
    await purchase.approvePurchaseOrder(order.id)
    const { receipt } = await purchase.receivePurchaseOrder(order.id)

    await db.saveAllocation({
      id: randomUUID(),
      tenantId: "00000000-0000-4000-8000-000000000001",
      docType: "payment",
      docId: randomUUID(),
      orderId: order.id,
      amount: { amount: 100, currency: order.total.currency },
      createdAt: new Date().toISOString(),
    })

    await expect(purchase.voidGoodsReceipt(receipt.id)).rejects.toMatchObject({
      code: "RECEIPT_NOT_VOIDABLE",
      message: expect.stringContaining("请先作废付款单"),
    })
    expect((await db.findReceipt(receipt.id))?.status).toBe("posted")
  })
})
