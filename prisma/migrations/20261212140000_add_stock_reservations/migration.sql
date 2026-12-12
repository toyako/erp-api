-- 占用明细表：建单逐批占用一条记录（同一订单行可跨多批/多仓多条），
-- 取消释放回原批、履约扣减原批、盘点超占按后建先释（LIFO）释放记录。
-- 不做存量回填：迁移前订单的聚合占用无法准确归属到订单，
-- 代码以「订单是否存在任意状态记录」区分新旧单，旧单走旧聚合逻辑。
CREATE TABLE "stock_reservations" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "order_no" TEXT NOT NULL,
    "order_line_id" TEXT NOT NULL,
    "sku_id" TEXT NOT NULL,
    "lot_id" TEXT NOT NULL,
    "batch_code" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "remaining_qty" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),

    CONSTRAINT "stock_reservations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "stock_reservations_order_id_idx" ON "stock_reservations"("order_id");
CREATE INDEX "stock_reservations_lot_id_idx" ON "stock_reservations"("lot_id");
CREATE INDEX "stock_reservations_tenant_id_status_idx" ON "stock_reservations"("tenant_id", "status");
