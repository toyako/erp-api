import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  ApprovalLevel,
  ApprovalRule,
  CreateApprovalRuleRequest,
  Role,
  UpdateApprovalRuleRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError } from '../domain/ports';
import { TENANT_ID } from '../domain/tenant';

/**
 * 审批流配置：每种单据一条规则（采购单 / 销售订单 / 付款单），levels 为多级审批人。
 * 规则本身只存数据，生效点在各单据 service + ApprovalService 引擎。
 * approverRole 为兼容旧字段：同步为最后一级角色（最后一级无角色时 admin）。
 */
function deriveApproverRole(levels: ApprovalLevel[]): Role {
  return levels[levels.length - 1]?.approverRole ?? 'admin';
}
@Injectable()
export class ApprovalRuleService {
  constructor(private readonly db: DatabasePort) {}

  listApprovalRules() {
    return this.db.listApprovalRules();
  }

  /** 新建规则：每种单据只有一条，同 docType 已有规则时报 409；levels 缺省一级管理员 */
  async createApprovalRule(input: CreateApprovalRuleRequest): Promise<ApprovalRule> {
    const existing = await this.db.listApprovalRules();
    if (existing.some((r) => r.docType === input.docType)) {
      throw new DomainError('CONFLICT', `审批规则 ${input.docType} 已存在`, 409);
    }
    const now = new Date().toISOString();
    const levels = (input.levels ?? [{ approverRole: 'admin' as const }]).map((l) => ({ ...l }));
    const rule: ApprovalRule = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      docType: input.docType,
      thresholdAmount: input.thresholdAmount,
      approverRole: deriveApproverRole(levels),
      levels,
      enabled: input.enabled,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.saveApprovalRule(rule);
    return rule;
  }

  async updateApprovalRule(id: string, input: UpdateApprovalRuleRequest): Promise<ApprovalRule> {
    const rule = await this.db.findApprovalRule(id);
    if (!rule) throw new DomainError('NOT_FOUND', `审批规则 ${id} 不存在`, 404);
    if (input.thresholdAmount !== undefined) rule.thresholdAmount = input.thresholdAmount;
    if (input.enabled !== undefined) rule.enabled = input.enabled;
    if (input.levels !== undefined) {
      rule.levels = input.levels.map((l) => ({ ...l }));
      rule.approverRole = deriveApproverRole(rule.levels);
    }
    rule.updatedAt = new Date().toISOString();
    await this.db.saveApprovalRule(rule);
    return rule;
  }
}
