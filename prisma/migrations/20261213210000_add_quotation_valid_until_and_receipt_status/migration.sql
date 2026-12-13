-- 流程整改批 Wave 0（契约与数据层 plumbing）：
-- 报价有效期 valid_until 可空 = 不过期（存量报价回填 null，行为不变，兼容演示数据）；
-- 入库单状态 status 默认 'posted'（存量入库单回填 posted），'voided' 为作废终态。
ALTER TABLE "quotations" ADD COLUMN "valid_until" TIMESTAMP(3);
ALTER TABLE "purchase_receipts" ADD COLUMN "status" TEXT NOT NULL DEFAULT 'posted';
