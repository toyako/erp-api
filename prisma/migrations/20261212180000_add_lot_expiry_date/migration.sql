-- 批次效期：expiry_date 可空、无默认值回填——存量批次为 NULL 即无期限，行为不变；
-- 采购入库可带到期日落批，管理端 PATCH /inventory/lots/:id 补录/修正。
-- 临期 [今天, 今天+30天] / 过期 < 今天按 Asia/Shanghai 自然日判定（domain/expiry.ts）；
-- 占用分配走 FEFO（到期早的先占、无期限最后）且跳过过期批，已占用后过期的占用不动。
ALTER TABLE "inventory_lots" ADD COLUMN "expiry_date" DATE;
