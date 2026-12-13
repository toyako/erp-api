import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  Allocation,
  ApprovalInstance,
  ApprovalListQuery,
  ApprovalRecord,
  ApprovalRule,
  ApprovalRuleDocType,
  Money,
  PageQueryParams,
  PaymentVoucher,
  PurchaseOrder,
  Role,
  UpdateApprovalRequest,
} from '@erp/contracts';
import { DatabasePort, DomainError, type Page } from '../domain/ports';
import { allocatedSum, remainingDue } from '../domain/finance';
import { AccountingService } from './accounting.service';
import { PermissionService } from './permission.service';
import { TENANT_ID } from '../domain/tenant';

/** 审批人：登录账号名 + 角色（controller 取 req.user；service 旧签名缺省时由 roles 兜底） */
export type ApprovalActor = {
  username: string;
  roles: Role[];
};

const ROLE_LABEL: Record<Role, string> = {
  admin: '管理员',
  sales: '销售',
  readonly: '只读',
};

const DOC_LABEL: Record<ApprovalRuleDocType, string> = {
  purchase_order: '采购单',
  sales_order: '销售订单',
  payment_voucher: '付款单',
};

/**
 * 付款单确认后可自动核销的采购单状态（与 PaymentVoucherService.autoAllocate 同口径，
 * 照抄一份避免 approval ↔ payment-voucher 循环依赖）。
 */
const ALLOCATABLE_PURCHASE_STATUSES: readonly PurchaseOrder['status'][] = [
  'submitted',
  'approved',
  'partially_received',
  'received',
];

/**
 * 审批引擎（2026-12-12 扩展）：多单据类型 + 多级顺序审批。
 * 生效点：采购单提交后、销售订单确认前、付款单确认前（见各 service）。
 * 命中规则生成实例（levels 快照，改规则不影响在途），逐级通过后才推进单据；
 * 任一级驳回即终止（采购单置 rejected 并记原因，销售 / 付款保持 draft 可改后重新发起）。
 * Purchase / Sales / Payment service 内部自建本类实例，构造签名保持 (db) 不变。
 */
@Injectable()
export class ApprovalService {
  private readonly permissions: PermissionService;
  private readonly ledger: AccountingService;

  constructor(
    private readonly db: DatabasePort,
    @Optional() permissions?: PermissionService,
  ) {
    this.permissions = permissions ?? new PermissionService(db);
    this.ledger = new AccountingService(db);
  }

  /** 命中判定：启用的同类型规则且金额 ≥ 门槛才命中（每种单据至多一条规则） */
  async matchRule(
    docType: ApprovalRuleDocType,
    amount: Money | number,
    tx?: DatabasePort,
  ): Promise<ApprovalRule | null> {
    const value = typeof amount === 'number' ? amount : amount.amount;
    const rules = await (tx ?? this.db).listApprovalRules();
    return (
      rules.find(
        (r) => r.docType === docType && r.enabled && value >= r.thresholdAmount.amount,
      ) ?? null
    );
  }

  /**
   * 确保单据有在途审批实例：已有 pending 直接返回它（规则之后改了也不影响在途）；
   * 命中且无 pending 时按规则快照新建；未命中返回 null（调用方走原流程）。
   */
  async ensureInstance(
    tx: DatabasePort,
    docType: ApprovalRuleDocType,
    docId: string,
    docNo: string,
    amount: Money,
  ): Promise<ApprovalInstance | null> {
    const pending = await tx.findPendingApprovalInstance(docType, docId);
    if (pending) return pending;
    const rule = await this.matchRule(docType, amount, tx);
    if (!rule) return null;
    const now = new Date().toISOString();
    const instance: ApprovalInstance = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      ruleId: rule.id,
      docType,
      docId,
      docNo,
      amount: { ...amount },
      status: 'pending',
      currentLevel: 1,
      totalLevels: rule.levels.length,
      levels: rule.levels.map((l) => ({ ...l })),
      createdAt: now,
      updatedAt: now,
      decidedAt: null,
    };
    await tx.saveApprovalInstance(instance);
    return instance;
  }

  /**
   * 当前级审批人判定：approverRole 指定时须在 actor.roles 中，permission 指定时须在
   * resolvePermissions(roles) 中（edit 蕴含 view），两项都给须同时满足。
   * admin 角色恒可审（与守卫 admin 全放行一致）——这意味着一级 sales、二级 admin 时
   * admin 能直接审一级，属有意裁决，不另做“管理员不能越级”的限制。
   */
  async canAct(actor: ApprovalActor, instance: ApprovalInstance): Promise<boolean> {
    if (instance.status !== 'pending') return false;
    if (actor.roles.includes('admin')) return true;
    const level = instance.levels[instance.currentLevel - 1];
    if (!level) return false;
    if (level.approverRole && !actor.roles.includes(level.approverRole)) return false;
    if (level.permission) {
      const granted = await this.permissions.resolvePermissions(actor.roles);
      if (!this.permissions.hasPermission(granted, level.permission)) return false;
    }
    return true;
  }

  /**
   * 对当前级做通过 / 驳回（须在事务内调用，记录 / 实例 / 单据推进同一事务）：
   * - 实例非 pending → 409；非当前级审批人 → 403（文案含需何角色 / 权限）；
   * - 单据状态与预期不符（采购 submitted / 销售 draft / 付款 draft）→ 409；
   * - approved 未到末级 → currentLevel+1 仍 pending；末级通过 → 实例 approved 并推进单据
   *   （采购 submitted→approved；销售 draft→confirmed；付款 draft→confirmed + 自动核销）；
   * - rejected → 实例 rejected 终止；采购 submitted→rejected 且 rejectReason=comment，
   *   销售 / 付款保持 draft（可改后重新发起，新建实例）。
   */
  async act(
    tx: DatabasePort,
    instanceId: string,
    actor: ApprovalActor,
    input: UpdateApprovalRequest,
  ): Promise<ApprovalInstance> {
    const instance = await tx.findApprovalInstance(instanceId);
    if (!instance) throw new DomainError('NOT_FOUND', `审批实例 ${instanceId} 不存在`, 404);
    if (instance.status !== 'pending') {
      throw new DomainError(
        'INVALID_STATE',
        `审批已结束（${instance.status}），不可重复审批`,
        409,
      );
    }
    const comment = input.comment?.trim() ? input.comment.trim() : null;
    if (input.status === 'rejected' && !comment) {
      throw new DomainError('INVALID_STATE', '驳回原因不能为空', 400);
    }
    if (!(await this.canAct(actor, instance))) {
      throw new DomainError('FORBIDDEN', this.forbiddenMessage(instance));
    }
    // 先验单据状态再落记录：状态不符 409 时不留半截记录（事务回滚之外再兜一层）
    await this.assertDocState(tx, instance);

    const now = new Date().toISOString();
    const record: ApprovalRecord = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      instanceId: instance.id,
      docType: instance.docType,
      docId: instance.docId,
      level: instance.currentLevel,
      action: input.status,
      actorUsername: actor.username,
      actorRoles: [...actor.roles],
      comment,
      createdAt: now,
    };
    await tx.saveApprovalRecord(record);

    instance.updatedAt = now;
    if (input.status === 'rejected') {
      instance.status = 'rejected';
      instance.decidedAt = now;
      await tx.saveApprovalInstance(instance);
      await this.applyRejected(tx, instance, comment as string);
      return instance;
    }
    if (instance.currentLevel < instance.totalLevels) {
      instance.currentLevel += 1;
      await tx.saveApprovalInstance(instance);
      return instance;
    }
    instance.status = 'approved';
    instance.currentLevel = instance.totalLevels;
    instance.decidedAt = now;
    await tx.saveApprovalInstance(instance);
    await this.applyApproved(tx, instance);
    return instance;
  }

  /** 单据取消 / 作废时终止在途审批：pending 实例置 cancelled（decidedAt 保持 null，非审批决定） */
  async cancelPending(
    tx: DatabasePort,
    docType: ApprovalRuleDocType,
    docId: string,
  ): Promise<void> {
    const pending = await tx.findPendingApprovalInstance(docType, docId);
    if (!pending) return;
    pending.status = 'cancelled';
    pending.updatedAt = new Date().toISOString();
    await tx.saveApprovalInstance(pending);
  }

  /**
   * 审批列表：mine=true 只留 pending 且当前账号能审当前级的（待我审批），
   * 其余按 docType / docId / status 过滤分页。
   */
  async listForActor(
    actor: ApprovalActor,
    query: ApprovalListQuery,
    params: PageQueryParams,
  ): Promise<Page<ApprovalInstance>> {
    const filter = {
      ...(query.docType ? { docType: query.docType } : {}),
      ...(query.docId ? { docId: query.docId } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    if (query.mine !== 'true') {
      return this.db.listApprovalInstances(params, filter);
    }
    const all = await this.collectInstances(filter);
    const mine: ApprovalInstance[] = [];
    for (const instance of all) {
      if (instance.status === 'pending' && (await this.canAct(actor, instance))) {
        mine.push(instance);
      }
    }
    const start = (params.page - 1) * params.pageSize;
    return {
      items: mine.slice(start, start + params.pageSize),
      total: mine.length,
      page: params.page,
      pageSize: params.pageSize,
    };
  }

  async getInstance(id: string): Promise<ApprovalInstance> {
    const instance = await this.db.findApprovalInstance(id);
    if (!instance) throw new DomainError('NOT_FOUND', `审批实例 ${id} 不存在`, 404);
    return instance;
  }

  /** 实例的审批记录时间线（先验实例存在 404，记录按级升序） */
  async listRecords(id: string, params: PageQueryParams): Promise<Page<ApprovalRecord>> {
    await this.getInstance(id);
    return this.db.listApprovalRecords(params, { instanceId: id });
  }

  /** PATCH /approvals/:id 入口：整单一个事务 */
  async updateApproval(
    id: string,
    actor: ApprovalActor,
    input: UpdateApprovalRequest,
  ): Promise<ApprovalInstance> {
    return this.db.runInTransaction((tx) => this.act(tx, id, actor, input));
  }

  /** 403 文案：含需何角色 / 权限；单级管理员时保留旧文案“需管理员审批” */
  private forbiddenMessage(instance: ApprovalInstance): string {
    const level = instance.levels[instance.currentLevel - 1];
    const needs: string[] = [];
    if (level?.approverRole) needs.push(`${ROLE_LABEL[level.approverRole]}审批`);
    if (level?.permission) needs.push(`权限 ${level.permission}`);
    const amount = (instance.amount.amount / 100).toFixed(2);
    return (
      `${DOC_LABEL[instance.docType]} ${instance.docNo} 金额 ¥${amount}，` +
      `第 ${instance.currentLevel}/${instance.totalLevels} 级需${needs.join('且需') || '管理员审批'}`
    );
  }

  /** 单据当前状态须与审批预期一致，否则 409（单据已被取消 / 推进时不许再审） */
  private async assertDocState(tx: DatabasePort, instance: ApprovalInstance): Promise<void> {
    const expected: Record<ApprovalRuleDocType, string> = {
      purchase_order: 'submitted',
      sales_order: 'draft',
      payment_voucher: 'draft',
    };
    const status = await this.docStatus(tx, instance);
    if (status !== expected[instance.docType]) {
      throw new DomainError(
        'INVALID_STATE',
        `${DOC_LABEL[instance.docType]} ${instance.docNo} 状态 ${status ?? '不存在'} 与审批预期 ${expected[instance.docType]} 不符，不可审批`,
        409,
      );
    }
  }

  private async docStatus(
    tx: DatabasePort,
    instance: ApprovalInstance,
  ): Promise<string | null> {
    switch (instance.docType) {
      case 'purchase_order':
        return (await tx.findPurchaseOrder(instance.docId))?.status ?? null;
      case 'sales_order':
        return (await tx.findOrder(instance.docId))?.status ?? null;
      case 'payment_voucher':
        return (await tx.findPaymentVoucher(instance.docId))?.status ?? null;
    }
  }

  /** 末级通过后推进单据（状态已由 assertDocState 验过） */
  private async applyApproved(tx: DatabasePort, instance: ApprovalInstance): Promise<void> {
    switch (instance.docType) {
      case 'purchase_order': {
        const order = await tx.findPurchaseOrder(instance.docId);
        if (!order) return;
        order.status = 'approved';
        await tx.savePurchaseOrder(order);
        return;
      }
      case 'sales_order': {
        const order = await tx.findOrder(instance.docId);
        if (!order) return;
        order.status = 'confirmed';
        await tx.saveOrder(order);
        return;
      }
      case 'payment_voucher': {
        const voucher = await tx.findPaymentVoucher(instance.docId);
        if (!voucher) return;
        voucher.status = 'confirmed';
        voucher.confirmedAt = new Date().toISOString();
        await tx.savePaymentVoucher(voucher);
        const allocated = voucher.purchaseOrderId
          ? await this.autoAllocatePayment(tx, voucher)
          : 0;
        // 总账：审批通过确认与直达确认同口径生成付款凭证（借应付 / 预付，贷银行 / 现金）
        await this.ledger.postPaymentConfirmed(tx, voucher, allocated);
        return;
      }
    }
  }

  /** 驳回终止：采购单置 rejected 并记原因；销售 / 付款保持 draft */
  private async applyRejected(
    tx: DatabasePort,
    instance: ApprovalInstance,
    comment: string,
  ): Promise<void> {
    if (instance.docType !== 'purchase_order') return;
    const order = await tx.findPurchaseOrder(instance.docId);
    if (!order) return;
    order.status = 'rejected';
    order.rejectReason = comment;
    await tx.savePurchaseOrder(order);
  }

  /**
   * 付款单审批通过确认后的自动核销（照抄 PaymentVoucherService.autoAllocate 口径）：
   * 挂单且采购单 submitted / approved / partially_received / received 时，
   * 核销 min（付款金额， 剩余应付）。
   */
  /** 返回本次自动核销额（分），供总账凭证借应付 / 借预付拆分；未核销返回 0 */
  private async autoAllocatePayment(
    tx: DatabasePort,
    voucher: PaymentVoucher,
  ): Promise<number> {
    const order = await tx.findPurchaseOrder(voucher.purchaseOrderId as string);
    if (!order) return 0;
    if (!ALLOCATABLE_PURCHASE_STATUSES.includes(order.status)) return 0;
    // 自动核销与 PaymentVoucherService 同口径校验供应商：不一致抛
    // ALLOCATION_PARTY_MISMATCH 拦截（审批事务回滚、实例仍 pending），
    // 引导作废付款单（连带终止审批）后按正确供应商重建，不静默错核；
    // 付款单未挂供应商的存量旧单无从校验、行为不变。
    if (voucher.supplierId && voucher.supplierId !== order.supplierId) {
      throw new DomainError(
        'ALLOCATION_PARTY_MISMATCH',
        `付款单 ${voucher.paymentNo} 的供应商与采购单 ${order.orderNo} 的供应商不一致，不可核销；` +
          '请核对供应商：作废付款单后按正确供应商重新建单再发起审批',
        409,
      );
    }
    const allocated = allocatedSum(await this.allocationsForOrder(tx, order.id));
    const remaining = remainingDue(order.total.amount, allocated);
    if (remaining <= 0) return 0;
    const amount = Math.min(voucher.amount.amount, remaining);
    await tx.saveAllocation({
      id: randomUUID(),
      tenantId: TENANT_ID,
      docType: 'payment',
      docId: voucher.id,
      orderId: order.id,
      amount: { amount, currency: voucher.amount.currency },
      createdAt: new Date().toISOString(),
    });
    return amount;
  }

  /** 分页循环拉全量（mine 过滤与核销汇总用，与既有 collectAll 同口径） */
  private async collectInstances(filter: {
    docType?: ApprovalRuleDocType;
    docId?: string;
    status?: ApprovalInstance['status'];
  }): Promise<ApprovalInstance[]> {
    const all: ApprovalInstance[] = [];
    let page = 1;
    for (;;) {
      const result = await this.db.listApprovalInstances({ page, pageSize: 200 }, filter);
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }

  private async allocationsForOrder(tx: DatabasePort, orderId: string): Promise<Allocation[]> {
    const all: Allocation[] = [];
    let page = 1;
    for (;;) {
      const result = await tx.listAllocations(
        { page, pageSize: 200 },
        { orderId, docType: 'payment' },
      );
      all.push(...result.items);
      if (all.length >= result.total || result.items.length === 0) break;
      page += 1;
    }
    return all;
  }
}
