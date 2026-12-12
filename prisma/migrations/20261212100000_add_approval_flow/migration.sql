-- 审批流扩展：多单据类型（采购单 / 销售订单 / 付款单）+ 多级顺序审批。
-- approval_rules 加 levels Json 列：存量行回填默认一级管理员，
-- 存量演示规则（采购单 ≥ ¥10,000、admin）行为不变（Render 只跑 migrate 不跑 seed）。
-- 新增 approval_instances（在途审批，levels 为生成时快照）与
-- approval_records（每一次通过 / 驳回一条，只增不改）。
ALTER TABLE "approval_rules" ADD COLUMN "levels" JSONB NOT NULL DEFAULT '[{"approverRole":"admin"}]'::jsonb;

CREATE TABLE "approval_instances" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "rule_id" TEXT,
    "doc_type" TEXT NOT NULL,
    "doc_id" TEXT NOT NULL,
    "doc_no" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "status" TEXT NOT NULL,
    "current_level" INTEGER NOT NULL,
    "total_levels" INTEGER NOT NULL,
    "levels" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMP(3),

    CONSTRAINT "approval_instances_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "approval_instances_doc_type_doc_id_idx" ON "approval_instances"("doc_type", "doc_id");
CREATE INDEX "approval_instances_tenant_id_status_idx" ON "approval_instances"("tenant_id", "status");

CREATE TABLE "approval_records" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "instance_id" TEXT NOT NULL,
    "doc_type" TEXT NOT NULL,
    "doc_id" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "actor_username" TEXT NOT NULL,
    "actor_roles" TEXT[] NOT NULL,
    "comment" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_records_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "approval_records_instance_id_idx" ON "approval_records"("instance_id");
CREATE INDEX "approval_records_doc_type_doc_id_idx" ON "approval_records"("doc_type", "doc_id");
