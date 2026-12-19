import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AccountingVoucher,
  Allocation,
  ApprovalInstance,
  ApprovalLevel,
  ApprovalRecord,
  ApprovalRule,
  AuditEvent,
  AuditEventListQuery,
  BalanceTransaction,
  BalanceTransactionListQuery,
  Category,
  CategoryTreeNode,
  Customer,
  CustomerFollowup,
  CustomerFollowupListQuery,
  Exchange,
  GoodsReceipt,
  GoodsReceiptListQuery,
  InventoryLot,
  Invoice,
  LevelRule,
  OrderLine,
  PageQueryParams,
  PaymentVoucher,
  PriceList,
  PriceTier,
  PriceTierListQuery,
  Principal,
  PurchaseOrder,
  PurchaseOrderLine,
  Quotation,
  QuotationLine,
  ReceiptVoucher,
  Rma,
  Role,
  RolePermission,
  SalesOrder,
  Shipment,
  ShipmentLine,
  Sku,
  Spu,
  StockReservation,
  Stocktake,
  Supplier,
  Transfer,
  UpdateLotRequest,
  Warehouse,
} from '@erp/contracts';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  DatabasePort,
  type AllocationListQuery,
  type ApprovalInstanceListQuery,
  type ApprovalRecordListQuery,
  type Page,
  type StockReservationListQuery,
  type VoucherListQuery,
} from '../domain/ports';

type Client = PrismaClient | Prisma.TransactionClient;

/** Prisma 客户端未生成（stub）时行记录无类型：报价行记录形状显式标注，免得落到 unknown */
type QuotationRow = {
  id: string;
  tenantId: string;
  quotationNo: string;
  customerId: string | null;
  status: string;
  validUntil: Date | null;
  convertedOrderId: string | null;
  amount: number;
  currency: string;
  createdAt: Date;
};

type QuotationLineRow = {
  id: string;
  skuId: string;
  quantity: number;
  unitAmount: number;
  currency: string;
};

/** Prisma 客户端未生成（stub）时行记录无类型：收付款三表记录形状显式标注，免得落到 unknown（照抄 QuotationRow 的做法） */
type ReceiptVoucherRow = {
  id: string;
  tenantId: string;
  receiptNo: string;
  customerId: string | null;
  orderId: string | null;
  amount: number;
  currency: string;
  method: string;
  status: string;
  remark: string | null;
  createdAt: Date;
  confirmedAt: Date | null;
};

type PaymentVoucherRow = {
  id: string;
  tenantId: string;
  paymentNo: string;
  supplierId: string | null;
  purchaseOrderId: string | null;
  amount: number;
  currency: string;
  method: string;
  status: string;
  remark: string | null;
  createdAt: Date;
  confirmedAt: Date | null;
};

type AllocationRow = {
  id: string;
  tenantId: string;
  docType: string;
  docId: string;
  orderId: string;
  amount: number;
  currency: string;
  createdAt: Date;
};

type AccountingVoucherRow = {
  id: string;
  tenantId: string;
  voucherNo: string;
  voucherDate: Date;
  summary: string;
  sourceType: string;
  sourceId: string | null;
  sourceNo: string | null;
  sourceEvent: string | null;
  status: string;
  totalDebit: number;
  totalCredit: number;
  currency: string;
  maker: string;
  approver: string | null;
  poster: string | null;
  reversalOfId: string | null;
  reversedById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type AccountingVoucherLineRow = {
  id: string;
  voucherId: string;
  accountCode: string;
  accountName: string;
  debit: number;
  credit: number;
  currency: string;
  summary: string | null;
  sort: number;
};

/** 审批三表行记录形状（照抄 AllocationRow 的做法，免得 stub 客户端下 row 落到 unknown） */
type ApprovalInstanceRow = {
  id: string;
  tenantId: string;
  ruleId: string | null;
  docType: string;
  docId: string;
  docNo: string;
  amount: number;
  currency: string;
  status: string;
  currentLevel: number;
  totalLevels: number;
  levels: unknown;
  createdAt: Date;
  updatedAt: Date;
  decidedAt: Date | null;
};

/** 占用明细行记录形状（照抄 AllocationRow 的做法，免得 stub 客户端下 row 落到 unknown） */
type StockReservationRow = {
  id: string;
  tenantId: string;
  orderId: string;
  orderNo: string;
  orderLineId: string;
  skuId: string;
  lotId: string;
  batchCode: string;
  location: string;
  quantity: number;
  remainingQty: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
};

type ApprovalRecordRow = {
  id: string;
  tenantId: string;
  instanceId: string;
  docType: string;
  docId: string;
  level: number;
  action: string;
  actorUsername: string;
  actorRoles: string[];
  comment: string | null;
  createdAt: Date;
};

/**
 * levels Json 列解析兜底：非数组 / 空数组 / 元素形状不对时回落一级 approverRole
 * （存量行迁移已回填默认一级 admin，这里再兜一层，免得脏数据把审批卡死）。
 */
function parseApprovalLevels(value: unknown, fallbackRole: string): ApprovalLevel[] {
  if (Array.isArray(value)) {
    const levels: ApprovalLevel[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const raw = item as { approverRole?: unknown; permission?: unknown };
      const level: ApprovalLevel = {
        ...(typeof raw.approverRole === 'string'
          ? { approverRole: raw.approverRole as ApprovalLevel['approverRole'] }
          : {}),
        ...(typeof raw.permission === 'string'
          ? { permission: raw.permission as ApprovalLevel['permission'] }
          : {}),
      };
      if (level.approverRole !== undefined || level.permission !== undefined) levels.push(level);
    }
    if (levels.length > 0) return levels;
  }
  return [{ approverRole: fallbackRole as ApprovalLevel['approverRole'] }];
}

function toApprovalInstance(row: ApprovalInstanceRow): ApprovalInstance {
  return {
    id: row.id,
    tenantId: row.tenantId,
    ruleId: row.ruleId,
    docType: row.docType as ApprovalInstance['docType'],
    docId: row.docId,
    docNo: row.docNo,
    amount: { amount: row.amount, currency: row.currency },
    status: row.status as ApprovalInstance['status'],
    currentLevel: row.currentLevel,
    totalLevels: row.totalLevels,
    levels: parseApprovalLevels(row.levels, 'admin'),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
  };
}

function toStockReservation(row: StockReservationRow): StockReservation {
  return {
    id: row.id,
    tenantId: row.tenantId,
    orderId: row.orderId,
    orderNo: row.orderNo,
    orderLineId: row.orderLineId,
    skuId: row.skuId,
    lotId: row.lotId,
    batchCode: row.batchCode,
    location: row.location,
    quantity: row.quantity,
    remainingQty: row.remainingQty,
    status: row.status as StockReservation['status'],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
  };
}

function toApprovalRecord(row: ApprovalRecordRow): ApprovalRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    instanceId: row.instanceId,
    docType: row.docType as ApprovalRecord['docType'],
    docId: row.docId,
    level: row.level,
    action: row.action as ApprovalRecord['action'],
    actorUsername: row.actorUsername,
    actorRoles: row.actorRoles as ApprovalRecord['actorRoles'],
    comment: row.comment,
    createdAt: row.createdAt.toISOString(),
  };
}

function toReceiptVoucher(row: ReceiptVoucherRow): ReceiptVoucher {
  return {
    id: row.id,
    tenantId: row.tenantId,
    receiptNo: row.receiptNo,
    customerId: row.customerId,
    orderId: row.orderId,
    amount: { amount: row.amount, currency: row.currency },
    method: row.method as ReceiptVoucher['method'],
    status: row.status as ReceiptVoucher['status'],
    ...(row.remark !== null ? { remark: row.remark } : {}),
    createdAt: row.createdAt.toISOString(),
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
  };
}

function toPaymentVoucher(row: PaymentVoucherRow): PaymentVoucher {
  return {
    id: row.id,
    tenantId: row.tenantId,
    paymentNo: row.paymentNo,
    supplierId: row.supplierId,
    purchaseOrderId: row.purchaseOrderId,
    amount: { amount: row.amount, currency: row.currency },
    method: row.method as PaymentVoucher['method'],
    status: row.status as PaymentVoucher['status'],
    ...(row.remark !== null ? { remark: row.remark } : {}),
    createdAt: row.createdAt.toISOString(),
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
  };
}

function toAllocation(row: AllocationRow): Allocation {
  return {
    id: row.id,
    tenantId: row.tenantId,
    docType: row.docType as Allocation['docType'],
    docId: row.docId,
    orderId: row.orderId,
    amount: { amount: row.amount, currency: row.currency },
    createdAt: row.createdAt.toISOString(),
  };
}

function toAccountingVoucher(
  row: AccountingVoucherRow,
  lines: AccountingVoucherLineRow[],
): AccountingVoucher {
  return {
    id: row.id,
    tenantId: row.tenantId,
    voucherNo: row.voucherNo,
    // DATE 列 Prisma 读写都是 UTC 午夜的 Date，对外一律 YYYY-MM-DD（与 expiryDate 同口径）
    voucherDate: row.voucherDate.toISOString().slice(0, 10),
    summary: row.summary,
    sourceType: row.sourceType as AccountingVoucher['sourceType'],
    sourceId: row.sourceId,
    sourceNo: row.sourceNo,
    sourceEvent: row.sourceEvent,
    status: row.status as AccountingVoucher['status'],
    lines: lines.map((line) => ({
      id: line.id,
      accountCode: line.accountCode,
      accountName: line.accountName,
      debit: { amount: line.debit, currency: line.currency },
      credit: { amount: line.credit, currency: line.currency },
      ...(line.summary !== null ? { summary: line.summary } : {}),
    })),
    totalDebit: { amount: row.totalDebit, currency: row.currency },
    totalCredit: { amount: row.totalCredit, currency: row.currency },
    maker: row.maker,
    approver: row.approver,
    poster: row.poster,
    reversalOfId: row.reversalOfId,
    reversedById: row.reversedById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPrincipal(row: {
  id: string;
  tenantId: string;
  username: string;
  displayName: string;
  roles: string[];
}): Principal {
  return {
    id: row.id,
    tenantId: row.tenantId,
    username: row.username,
    displayName: row.displayName,
    roles: row.roles as Role[],
  };
}

function toSku(row: {
  id: string;
  spuId: string;
  code: string;
  spec: string;
  unit: string;
  enabled: boolean;
  costAmount: number | null;
  costCurrency: string | null;
}): Sku {
  return {
    id: row.id,
    spuId: row.spuId,
    code: row.code,
    spec: row.spec,
    unit: row.unit,
    enabled: row.enabled,
    cost: row.costAmount !== null && row.costCurrency !== null ? { amount: row.costAmount, currency: row.costCurrency } : null,
  };
}

function toSpu(row: {
  id: string;
  tenantId: string;
  name: string;
  categoryCode: string;
  description: string | null;
  enabled: boolean;
}): Spu {
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    categoryCode: row.categoryCode,
    ...(row.description !== null ? { description: row.description } : {}),
    enabled: row.enabled,
  };
}

/**
 * 到期日转换：DB 为 DATE 列，Prisma 读写都是 UTC 午夜的 Date；
 * 对外一律 YYYY-MM-DD 字符串或 null（无期限），与 InMemory 适配器同口径。
 */
function expiryDateToDb(expiryDate: string | null | undefined): Date | null {
  return expiryDate ? new Date(`${expiryDate}T00:00:00.000Z`) : null;
}

function expiryDateFromDb(value: Date | null | undefined): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}

function toLot(row: {
  id: string;
  tenantId: string;
  skuId: string;
  batchCode: string;
  location: string;
  availableQty: number;
  reservedQty: number;
  totalQty: number;
  expiryDate: Date | null;
  aisle: number | null;
  bay: number | null;
  level: number | null;
}): InventoryLot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    skuId: row.skuId,
    batchCode: row.batchCode,
    location: row.location,
    availableQty: row.availableQty,
    reservedQty: row.reservedQty,
    totalQty: row.totalQty,
    expiryDate: expiryDateFromDb(row.expiryDate),
    // 三列同有值才组货位；任一为空按未编货位（存量批次三列皆 null）
    shelfPosition:
      row.aisle != null && row.bay != null && row.level != null
        ? { aisle: row.aisle, bay: row.bay, level: row.level }
        : null,
  };
}

function toSupplier(row: {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  contact: string | null;
  phone: string | null;
  rating: number;
  enabled: boolean;
}): Supplier {
  return {
    id: row.id,
    tenantId: row.tenantId,
    code: row.code,
    name: row.name,
    ...(row.contact ? { contact: row.contact } : {}),
    ...(row.phone ? { phone: row.phone } : {}),
    rating: row.rating,
    enabled: row.enabled,
  };
}

function toCustomer(row: {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  phone: string | null;
  level: string;
  enabled: boolean;
  balanceAmount: number;
  balanceCurrency: string;
  creditLimitAmount: number | null;
  creditLimitCurrency: string;
  createdAt: Date;
}): Customer {
  return {
    id: row.id,
    tenantId: row.tenantId,
    code: row.code,
    name: row.name,
    phone: row.phone,
    level: row.level as Customer['level'],
    enabled: row.enabled,
    // 累计消费不在库里存，由 CustomerService 聚合订单算出
    totalSpent: { amount: 0, currency: 'CNY' },
    balance: { amount: row.balanceAmount, currency: row.balanceCurrency },
    // 信用额度：amount 为 null = 不限额
    creditLimit:
      row.creditLimitAmount === null
        ? null
        : { amount: row.creditLimitAmount, currency: row.creditLimitCurrency },
    createdAt: row.createdAt.toISOString(),
  };
}

function toLevelRule(row: {
  id: string;
  tenantId: string;
  level: string;
  minSpentAmount: number;
  minSpentCurrency: string;
}): LevelRule {
  return {
    id: row.id,
    tenantId: row.tenantId,
    level: row.level as LevelRule['level'],
    minSpent: { amount: row.minSpentAmount, currency: row.minSpentCurrency },
  };
}

function toFollowup(row: {
  id: string;
  tenantId: string;
  customerId: string;
  content: string;
  nextAt: Date | null;
  done: boolean;
  createdAt: Date;
}): CustomerFollowup {
  return {
    id: row.id,
    tenantId: row.tenantId,
    customerId: row.customerId,
    content: row.content,
    nextAt: row.nextAt ? row.nextAt.toISOString() : null,
    done: row.done,
    createdAt: row.createdAt.toISOString(),
  };
}

function toBalanceTx(row: {
  id: string;
  tenantId: string;
  customerId: string;
  kind: string;
  amount: number;
  amountCurrency: string;
  balanceAfter: number;
  balanceAfterCurrency: string;
  remark: string | null;
  createdAt: Date;
}): BalanceTransaction {
  return {
    id: row.id,
    tenantId: row.tenantId,
    customerId: row.customerId,
    kind: row.kind as BalanceTransaction['kind'],
    amount: { amount: row.amount, currency: row.amountCurrency },
    balanceAfter: { amount: row.balanceAfter, currency: row.balanceAfterCurrency },
    remark: row.remark,
    createdAt: row.createdAt.toISOString(),
  };
}

function toRma(row: {
  id: string;
  tenantId: string;
  rmaNo: string;
  orderId: string;
  skuId: string;
  quantity: number;
  reason: string;
  status: string;
  refundAmount: number;
  currency: string;
  rejectReason: string | null;
  createdAt: Date;
  receivedAt: Date | null;
}): Rma {
  return {
    id: row.id,
    tenantId: row.tenantId,
    rmaNo: row.rmaNo,
    orderId: row.orderId,
    skuId: row.skuId,
    quantity: row.quantity,
    reason: row.reason,
    status: row.status as Rma['status'],
    refundAmount: { amount: row.refundAmount, currency: row.currency },
    rejectReason: row.rejectReason,
    createdAt: row.createdAt.toISOString(),
    receivedAt: row.receivedAt ? row.receivedAt.toISOString() : null,
  };
}

function toApprovalRule(row: {
  id: string;
  tenantId: string;
  docType: string;
  thresholdAmount: number;
  thresholdCurrency: string;
  approverRole: string;
  levels?: unknown;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}): ApprovalRule {
  return {
    id: row.id,
    tenantId: row.tenantId,
    docType: row.docType as ApprovalRule['docType'],
    thresholdAmount: { amount: row.thresholdAmount, currency: row.thresholdCurrency },
    approverRole: row.approverRole as ApprovalRule['approverRole'],
    levels: parseApprovalLevels(row.levels, row.approverRole),
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRolePermission(row: {
  id: string;
  tenantId: string;
  role: string;
  permission: string;
  granted: boolean;
  createdAt: Date;
  updatedAt: Date;
}): RolePermission {
  return {
    id: row.id,
    tenantId: row.tenantId,
    role: row.role as RolePermission['role'],
    permission: row.permission as RolePermission['permission'],
    granted: row.granted,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toExchange(row: {
  id: string;
  tenantId: string;
  exchangeNo: string;
  orderId: string;
  returnSkuId: string;
  returnQty: number;
  exchangeSkuId: string;
  exchangeQty: number;
  diffAmount: number | null;
  diffCurrency: string;
  status: string;
  rejectReason: string | null;
  createdAt: Date;
  receivedAt: Date | null;
  exchangedAt: Date | null;
}): Exchange {
  return {
    id: row.id,
    tenantId: row.tenantId,
    exchangeNo: row.exchangeNo,
    orderId: row.orderId,
    returnSkuId: row.returnSkuId,
    returnQty: row.returnQty,
    exchangeSkuId: row.exchangeSkuId,
    exchangeQty: row.exchangeQty,
    diffAmount: row.diffAmount === null ? null : { amount: row.diffAmount, currency: row.diffCurrency },
    status: row.status as Exchange['status'],
    rejectReason: row.rejectReason,
    createdAt: row.createdAt.toISOString(),
    receivedAt: row.receivedAt ? row.receivedAt.toISOString() : null,
    exchangedAt: row.exchangedAt ? row.exchangedAt.toISOString() : null,
  };
}

function toShipment(
  row: {
    id: string;
    tenantId: string;
    shipmentNo: string;
    orderId: string;
    orderNo: string;
    status: string;
    carrier: string | null;
    trackingNo: string | null;
    createdAt: Date;
    shippedAt: Date | null;
    deliveredAt: Date | null;
  },
  lines: ShipmentLine[],
): Shipment {
  return {
    id: row.id,
    tenantId: row.tenantId,
    shipmentNo: row.shipmentNo,
    orderId: row.orderId,
    orderNo: row.orderNo,
    status: row.status as Shipment['status'],
    lines: lines.map((l) => ({ skuId: l.skuId, quantity: l.quantity, batchCode: l.batchCode })),
    carrier: row.carrier,
    trackingNo: row.trackingNo,
    createdAt: row.createdAt.toISOString(),
    shippedAt: row.shippedAt ? row.shippedAt.toISOString() : null,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
  };
}

function toInvoice(row: {
  id: string;
  tenantId: string;
  invoiceNo: string;
  orderId: string;
  orderNo: string;
  customerId: string | null;
  amount: number;
  currency: string;
  type: string;
  title: string;
  status: string;
  createdAt: Date;
  issuedAt: Date | null;
}): Invoice {
  return {
    id: row.id,
    tenantId: row.tenantId,
    invoiceNo: row.invoiceNo,
    orderId: row.orderId,
    orderNo: row.orderNo,
    customerId: row.customerId,
    amount: { amount: row.amount, currency: row.currency },
    type: row.type as Invoice['type'],
    title: row.title,
    status: row.status as Invoice['status'],
    createdAt: row.createdAt.toISOString(),
    issuedAt: row.issuedAt ? row.issuedAt.toISOString() : null,
  };
}

function toTransfer(row: {
  id: string;
  tenantId: string;
  transferNo: string;
  skuId: string;
  fromLocation: string;
  toLocation: string;
  quantity: number;
  status: string;
  batchCode: string | null;
  rejectReason: string | null;
  createdAt: Date;
  completedAt: Date | null;
}): Transfer {
  return {
    id: row.id,
    tenantId: row.tenantId,
    transferNo: row.transferNo,
    skuId: row.skuId,
    fromLocation: row.fromLocation,
    toLocation: row.toLocation,
    quantity: row.quantity,
    status: row.status as Transfer['status'],
    batchCode: row.batchCode,
    rejectReason: row.rejectReason,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

function toStocktake(row: {
  id: string;
  tenantId: string;
  stocktakeNo: string;
  lotId: string;
  skuId: string;
  countedQty: number;
  systemQty: number;
  difference: number;
  status: string;
  createdAt: Date;
  confirmedAt: Date | null;
}): Stocktake {
  return {
    id: row.id,
    tenantId: row.tenantId,
    stocktakeNo: row.stocktakeNo,
    lotId: row.lotId,
    skuId: row.skuId,
    countedQty: row.countedQty,
    systemQty: row.systemQty,
    difference: row.difference,
    status: row.status as Stocktake['status'],
    createdAt: row.createdAt.toISOString(),
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
  };
}

/** 分页参数换算：Prisma skip/take */
function pageArgs(params: PageQueryParams) {
  return { skip: (params.page - 1) * params.pageSize, take: params.pageSize };
}

/** 审计事件：payload 只存 { detail } 请求体摘要；其他形状的旧数据一律视为 null */
function toAuditEvent(row: {
  id: string;
  tenantId: string;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string | null;
  payload: unknown;
  createdAt: Date;
}): AuditEvent {
  const payload =
    row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
      ? (row.payload as Record<string, unknown>)
      : null;
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    payload: payload && typeof payload.detail === 'string' ? { detail: payload.detail } : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** 组装分页结果，与 HTTP 响应形状一致 */
function toPage<T>(items: T[], total: number, params: PageQueryParams): Page<T> {
  return { items, total, page: params.page, pageSize: params.pageSize };
}

function toPrice(row: {
  id: string;
  skuId: string;
  channelCode: string;
  amount: number;
  currency: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}): PriceList {
  return {
    id: row.id,
    skuId: row.skuId,
    channelCode: row.channelCode,
    price: { amount: row.amount, currency: row.currency },
    effectiveFrom: row.effectiveFrom.toISOString(),
    ...(row.effectiveTo ? { effectiveTo: row.effectiveTo.toISOString() } : {}),
  };
}

function toPriceTier(row: {
  id: string;
  tenantId: string;
  skuId: string;
  channelCode: string;
  minQty: number;
  amount: number;
  currency: string;
  enabled: boolean;
}): PriceTier {
  return {
    id: row.id,
    tenantId: row.tenantId,
    skuId: row.skuId,
    channelCode: row.channelCode,
    minQty: row.minQty,
    price: { amount: row.amount, currency: row.currency },
    enabled: row.enabled,
  };
}

function toCategory(row: {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  parentId: string | null;
  sort: number;
  enabled: boolean;
}): Category {
  return {
    id: row.id,
    tenantId: row.tenantId,
    code: row.code,
    name: row.name,
    parentId: row.parentId,
    sort: row.sort,
    enabled: row.enabled,
  };
}

function toWarehouse(row: {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  address: string | null;
  enabled: boolean;
}): Warehouse {
  return {
    id: row.id,
    tenantId: row.tenantId,
    code: row.code,
    name: row.name,
    ...(row.address ? { address: row.address } : {}),
    enabled: row.enabled,
  };
}

/** 生产适配器：Supabase / 自建 PostgreSQL，实现同一 DatabasePort */
@Injectable()
export class PrismaDatabase extends DatabasePort {
  constructor(private readonly client: Client) {
    super();
  }

  async findPrincipalByUsername(username: string) {
    const row = await this.client.principal.findUnique({ where: { username } });
    return row ? toPrincipal(row) : null;
  }

  async findPasswordHash(username: string) {
    const row = await this.client.principal.findUnique({
      where: { username },
      select: { passwordHash: true },
    });
    return row?.passwordHash ?? null;
  }

  async findPrincipal(id: string) {
    const row = await this.client.principal.findUnique({ where: { id } });
    return row ? toPrincipal(row) : null;
  }

  async savePrincipal(principal: Principal, passwordHash: string) {
    await this.client.principal.upsert({
      where: { id: principal.id },
      create: {
        id: principal.id,
        tenantId: principal.tenantId,
        username: principal.username,
        displayName: principal.displayName,
        roles: [...principal.roles],
        passwordHash,
      },
      update: { displayName: principal.displayName, roles: [...principal.roles], passwordHash },
    });
  }

  async listPrincipals(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.principal.findMany({ orderBy: { username: 'asc' }, ...pageArgs(params) }),
      this.client.principal.count(),
    ]);
    return toPage(rows.map(toPrincipal), total, params);
  }

  async listSpus(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.spu.findMany({ orderBy: { name: 'asc' }, ...pageArgs(params) }),
      this.client.spu.count(),
    ]);
    return toPage(rows.map(toSpu), total, params);
  }

  async findSpu(id: string) {
    const row = await this.client.spu.findUnique({ where: { id } });
    return row ? toSpu(row) : null;
  }

  async saveSpu(spu: Spu) {
    await this.client.spu.upsert({
      where: { id: spu.id },
      create: {
        id: spu.id,
        tenantId: spu.tenantId,
        name: spu.name,
        categoryCode: spu.categoryCode,
        description: spu.description ?? null,
        enabled: spu.enabled,
      },
      update: {
        name: spu.name,
        categoryCode: spu.categoryCode,
        description: spu.description ?? null,
        enabled: spu.enabled,
      },
    });
  }

  async listSkus(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.sku.findMany({ orderBy: { code: 'asc' }, ...pageArgs(params) }),
      this.client.sku.count(),
    ]);
    return toPage(rows.map(toSku), total, params);
  }

  async findSku(id: string) {
    const row = await this.client.sku.findUnique({ where: { id } });
    return row ? toSku(row) : null;
  }

  async saveSku(sku: Sku) {
    await this.client.sku.upsert({
      where: { id: sku.id },
      create: {
        id: sku.id,
        spuId: sku.spuId,
        code: sku.code,
        spec: sku.spec,
        unit: sku.unit,
        enabled: sku.enabled,
        costAmount: sku.cost ? sku.cost.amount : null,
        costCurrency: sku.cost ? sku.cost.currency : null,
      },
      update: {
        spec: sku.spec,
        unit: sku.unit,
        enabled: sku.enabled,
        costAmount: sku.cost ? sku.cost.amount : null,
        costCurrency: sku.cost ? sku.cost.currency : null,
      },
    });
  }

  async findPriceBySku(skuId: string) {
    const row = await this.client.priceList.findFirst({
      where: { skuId, effectiveTo: null },
      orderBy: { effectiveFrom: 'desc' },
    });
    return row ? toPrice(row) : null;
  }

  async listPrices(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.priceList.findMany({
        orderBy: [{ skuId: 'asc' }, { effectiveFrom: 'desc' }],
        ...pageArgs(params),
      }),
      this.client.priceList.count(),
    ]);
    return toPage(rows.map(toPrice), total, params);
  }

  async findPrice(id: string) {
    const row = await this.client.priceList.findUnique({ where: { id } });
    return row ? toPrice(row) : null;
  }

  async savePrice(price: PriceList) {
    await this.client.priceList.upsert({
      where: { id: price.id },
      create: {
        id: price.id,
        skuId: price.skuId,
        channelCode: price.channelCode,
        amount: price.price.amount,
        currency: price.price.currency,
        effectiveFrom: new Date(price.effectiveFrom),
        effectiveTo: price.effectiveTo ? new Date(price.effectiveTo) : null,
      },
      update: {
        amount: price.price.amount,
        currency: price.price.currency,
        effectiveTo: price.effectiveTo ? new Date(price.effectiveTo) : null,
      },
    });
  }

  async listPriceTiers(params: PageQueryParams, query?: PriceTierListQuery) {
    const where = query?.skuId ? { skuId: query.skuId } : {};
    const [rows, total] = await Promise.all([
      this.client.priceTier.findMany({ where, orderBy: [{ skuId: 'asc' }, { minQty: 'asc' }], ...pageArgs(params) }),
      this.client.priceTier.count({ where }),
    ]);
    return toPage(rows.map(toPriceTier), total, params);
  }

  async findPriceTier(id: string) {
    const row = await this.client.priceTier.findUnique({ where: { id } });
    return row ? toPriceTier(row) : null;
  }

  async savePriceTier(tier: PriceTier) {
    await this.client.priceTier.upsert({
      where: { id: tier.id },
      create: {
        id: tier.id,
        tenantId: tier.tenantId,
        skuId: tier.skuId,
        channelCode: tier.channelCode,
        minQty: tier.minQty,
        amount: tier.price.amount,
        currency: tier.price.currency,
        enabled: tier.enabled,
      },
      update: { minQty: tier.minQty, amount: tier.price.amount, currency: tier.price.currency, enabled: tier.enabled },
    });
  }

  async deletePriceTier(id: string) {
    await this.client.priceTier.delete({ where: { id } });
  }

  async findBestPriceTier(skuId: string, quantity: number, channelCode: string) {
    const row = await this.client.priceTier.findFirst({
      where: { skuId, channelCode, enabled: true, minQty: { lte: quantity } },
      orderBy: { minQty: 'desc' },
    });
    return row ? toPriceTier(row) : null;
  }

  async listCategories(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.category.findMany({ orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }], ...pageArgs(params) }),
      this.client.category.count(),
    ]);
    return toPage(rows.map(toCategory), total, params);
  }

  async findCategory(id: string) {
    const row = await this.client.category.findUnique({ where: { id } });
    return row ? toCategory(row) : null;
  }

  async findCategoryByCode(code: string) {
    const row = await this.client.category.findUnique({ where: { code } });
    return row ? toCategory(row) : null;
  }

  async saveCategory(category: Category) {
    await this.client.category.upsert({
      where: { id: category.id },
      create: {
        id: category.id,
        tenantId: category.tenantId,
        code: category.code,
        name: category.name,
        parentId: category.parentId,
        sort: category.sort,
        enabled: category.enabled,
      },
      update: { name: category.name, parentId: category.parentId, sort: category.sort, enabled: category.enabled },
    });
  }

  async deleteCategory(id: string) {
    await this.client.category.delete({ where: { id } });
  }

  async listCategoryTree() {
    const rows = await this.client.category.findMany({ orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }] });
    const nodes = new Map<string, CategoryTreeNode>();
    for (const row of rows) nodes.set(row.id, { ...toCategory(row), children: [] });
    const roots: CategoryTreeNode[] = [];
    for (const node of nodes.values()) {
      if (node.parentId && nodes.has(node.parentId)) nodes.get(node.parentId)!.children.push(node);
      else roots.push(node);
    }
    return roots;
  }

  async listWarehouses(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.warehouse.findMany({ orderBy: { createdAt: 'asc' }, ...pageArgs(params) }),
      this.client.warehouse.count(),
    ]);
    return toPage(rows.map(toWarehouse), total, params);
  }

  async findWarehouse(id: string) {
    const row = await this.client.warehouse.findUnique({ where: { id } });
    return row ? toWarehouse(row) : null;
  }

  async findWarehouseByCode(code: string) {
    const row = await this.client.warehouse.findUnique({ where: { code } });
    return row ? toWarehouse(row) : null;
  }

  async saveWarehouse(warehouse: Warehouse) {
    await this.client.warehouse.upsert({
      where: { id: warehouse.id },
      create: {
        id: warehouse.id,
        tenantId: warehouse.tenantId,
        code: warehouse.code,
        name: warehouse.name,
        address: warehouse.address ?? null,
        enabled: warehouse.enabled,
      },
      update: { name: warehouse.name, address: warehouse.address ?? null, enabled: warehouse.enabled },
    });
  }

  async listLots(params: PageQueryParams) {
    // 列表固定序 (batchCode, location, id) 确定排序分页，与 InMemory 适配器同口径；
    // FEFO 分配序只在占用分配时用（domain/expiry.ts），列表不按效期排。
    const [rows, total] = await Promise.all([
      this.client.inventoryLot.findMany({
        orderBy: [{ batchCode: 'asc' }, { location: 'asc' }, { id: 'asc' }],
        ...pageArgs(params),
      }),
      this.client.inventoryLot.count(),
    ]);
    return toPage(rows.map(toLot), total, params);
  }

  async findLot(id: string) {
    const row = await this.client.inventoryLot.findUnique({ where: { id } });
    return row ? toLot(row) : null;
  }

  async updateLot(id: string, patch: UpdateLotRequest) {
    const existing = await this.client.inventoryLot.findUnique({ where: { id } });
    if (!existing) return null;
    try {
      const row = await this.client.inventoryLot.update({
        where: { id },
        data: {
          ...(patch.expiryDate !== undefined
            ? { expiryDate: expiryDateToDb(patch.expiryDate) }
            : {}),
          ...(patch.shelfPosition !== undefined
            ? {
                aisle: patch.shelfPosition?.aisle ?? null,
                bay: patch.shelfPosition?.bay ?? null,
                level: patch.shelfPosition?.level ?? null,
              }
            : {}),
        },
      });
      return toLot(row);
    } catch (e) {
      // 查到后、更新前被删的竞态：与不存在同口径返回 null（service 转 404）
      if ((e as { code?: string })?.code === 'P2025') return null;
      throw e;
    }
  }

  /**
   * 同一 SKU 有多个批次时按批次号、库位、id 固定排序取第一批。
   * 存量旧单（无占用明细）的取消释放 / 履约扣减仍走这里，必须命中同一批次；
   * 新单建单逐批占用走 listLotsBySku、释放/扣减按占用明细回原批。
   * 与 InMemory 适配器同一口径。
   */
  async findLotBySku(skuId: string) {
    const row = await this.client.inventoryLot.findFirst({
      where: { skuId },
      orderBy: [{ batchCode: 'asc' }, { location: 'asc' }, { id: 'asc' }],
    });
    return row ? toLot(row) : null;
  }

  async listLotsBySku(skuId: string) {
    const rows = await this.client.inventoryLot.findMany({
      where: { skuId },
      orderBy: [{ batchCode: 'asc' }, { location: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toLot);
  }

  async listReservations(params: PageQueryParams, query?: StockReservationListQuery) {
    const where = {
      ...(query?.orderId ? { orderId: query.orderId } : {}),
      ...(query?.lotId ? { lotId: query.lotId } : {}),
      ...(query?.status ? { status: query.status } : {}),
    };
    const [rows, total]: [StockReservationRow[], number] = await Promise.all([
      this.client.stockReservation.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        ...pageArgs(params),
      }),
      this.client.stockReservation.count({ where }),
    ]);
    return toPage(rows.map(toStockReservation), total, params);
  }

  async saveReservation(reservation: StockReservation) {
    await this.client.stockReservation.upsert({
      where: { id: reservation.id },
      create: {
        id: reservation.id,
        tenantId: reservation.tenantId,
        orderId: reservation.orderId,
        orderNo: reservation.orderNo,
        orderLineId: reservation.orderLineId,
        skuId: reservation.skuId,
        lotId: reservation.lotId,
        batchCode: reservation.batchCode,
        location: reservation.location,
        quantity: reservation.quantity,
        remainingQty: reservation.remainingQty,
        status: reservation.status,
        createdAt: new Date(reservation.createdAt),
        updatedAt: new Date(reservation.updatedAt),
        closedAt: reservation.closedAt ? new Date(reservation.closedAt) : null,
      },
      // 占用归属字段（订单/批次/原始量）不变，只更新剩余量与结清状态
      update: {
        remainingQty: reservation.remainingQty,
        status: reservation.status,
        updatedAt: new Date(reservation.updatedAt),
        closedAt: reservation.closedAt ? new Date(reservation.closedAt) : null,
      },
    });
  }

  async findLotByBatchCode(batchCode: string) {
    // 同批次号多仓多批时按批次固定序取第一批，与 InMemory 适配器同口径
    const row = await this.client.inventoryLot.findFirst({
      where: { batchCode },
      orderBy: [{ batchCode: 'asc' }, { location: 'asc' }, { id: 'asc' }],
    });
    return row ? toLot(row) : null;
  }

  async saveLot(lot: InventoryLot) {
    await this.client.inventoryLot.upsert({
      where: { id: lot.id },
      create: {
        id: lot.id,
        tenantId: lot.tenantId,
        skuId: lot.skuId,
        batchCode: lot.batchCode,
        location: lot.location,
        availableQty: lot.availableQty,
        reservedQty: lot.reservedQty,
        totalQty: lot.totalQty,
        expiryDate: expiryDateToDb(lot.expiryDate),
        aisle: lot.shelfPosition?.aisle ?? null,
        bay: lot.shelfPosition?.bay ?? null,
        level: lot.shelfPosition?.level ?? null,
      },
      update: {
        availableQty: lot.availableQty,
        reservedQty: lot.reservedQty,
        totalQty: lot.totalQty,
        expiryDate: expiryDateToDb(lot.expiryDate),
        aisle: lot.shelfPosition?.aisle ?? null,
        bay: lot.shelfPosition?.bay ?? null,
        level: lot.shelfPosition?.level ?? null,
      },
    });
  }

  async saveOrder(order: SalesOrder) {
    await this.client.salesOrder.upsert({
      where: { id: order.id },
      create: {
        id: order.id,
        tenantId: order.tenantId,
        orderNo: order.orderNo,
        customerId: order.customerId ?? null,
        status: order.status,
        amount: order.total.amount,
        currency: order.total.currency,
        createdAt: new Date(order.createdAt),
      },
      update: { status: order.status, amount: order.total.amount, customerId: order.customerId ?? null },
    });
    // schema 未定义反向关系字段，行项单独写入（事务超时已放宽到 20s）
    await this.client.orderLine.deleteMany({ where: { orderId: order.id } });
    await this.client.orderLine.createMany({
      data: order.lines.map((line) => ({
        id: line.id,
        orderId: order.id,
        skuId: line.skuId,
        quantity: line.quantity,
        unitAmount: line.unitPrice.amount,
        currency: line.unitPrice.currency,
      })),
    });
  }

  async saveQuotation(quotation: Quotation) {
    await this.client.quotation.upsert({
      where: { id: quotation.id },
      create: {
        id: quotation.id,
        tenantId: quotation.tenantId,
        quotationNo: quotation.quotationNo,
        customerId: quotation.customerId ?? null,
        status: quotation.status,
        validUntil: quotation.validUntil ? new Date(quotation.validUntil) : null,
        convertedOrderId: quotation.convertedOrderId ?? null,
        amount: quotation.total.amount,
        currency: quotation.total.currency,
        createdAt: new Date(quotation.createdAt),
      },
      update: {
        status: quotation.status,
        amount: quotation.total.amount,
        customerId: quotation.customerId ?? null,
        validUntil: quotation.validUntil ? new Date(quotation.validUntil) : null,
        convertedOrderId: quotation.convertedOrderId ?? null,
      },
    });
    // schema 未定义反向关系字段，行项单独写入（照抄 saveOrder 的做法）
    await this.client.quotationLine.deleteMany({ where: { quotationId: quotation.id } });
    await this.client.quotationLine.createMany({
      data: quotation.lines.map((line) => ({
        id: line.id,
        quotationId: quotation.id,
        skuId: line.skuId,
        quantity: line.quantity,
        unitAmount: line.unitPrice.amount,
        currency: line.unitPrice.currency,
      })),
    });
  }

  async listSuppliers(params: PageQueryParams) {
    // search 子串匹配 code / name / contact，不区分大小写，与 InMemory 适配器同口径
    //（此前两边都忽略 search，契约测试真库首跑抓到 total 漂移）。
    const kw = params.search?.trim();
    const where = kw
      ? {
          OR: [
            { code: { contains: kw, mode: 'insensitive' as const } },
            { name: { contains: kw, mode: 'insensitive' as const } },
            { contact: { contains: kw, mode: 'insensitive' as const } },
          ],
        }
      : {};
    const [rows, total] = await Promise.all([
      this.client.supplier.findMany({ where, orderBy: { createdAt: 'asc' }, ...pageArgs(params) }),
      this.client.supplier.count({ where }),
    ]);
    return toPage(rows.map(toSupplier), total, params);
  }

  async findSupplier(id: string) {
    const row = await this.client.supplier.findUnique({ where: { id } });
    return row ? toSupplier(row) : null;
  }

  async saveSupplier(supplier: Supplier) {
    await this.client.supplier.upsert({
      where: { id: supplier.id },
      create: {
        id: supplier.id,
        tenantId: supplier.tenantId,
        code: supplier.code,
        name: supplier.name,
        contact: supplier.contact ?? null,
        phone: supplier.phone ?? null,
        rating: supplier.rating,
        enabled: supplier.enabled,
      },
      update: {
        name: supplier.name,
        contact: supplier.contact ?? null,
        phone: supplier.phone ?? null,
        rating: supplier.rating,
        enabled: supplier.enabled,
      },
    });
  }

  async listCustomers(params: PageQueryParams) {
    const kw = params.search?.trim();
    const where = kw
      ? {
          OR: [
            { code: { contains: kw, mode: 'insensitive' as const } },
            { name: { contains: kw, mode: 'insensitive' as const } },
            { phone: { contains: kw, mode: 'insensitive' as const } },
          ],
        }
      : {};
    const [rows, total] = await Promise.all([
      this.client.customer.findMany({ where, orderBy: { code: 'asc' }, ...pageArgs(params) }),
      this.client.customer.count({ where }),
    ]);
    return toPage(rows.map(toCustomer), total, params);
  }

  async findCustomer(id: string) {
    const row = await this.client.customer.findUnique({ where: { id } });
    return row ? toCustomer(row) : null;
  }

  async saveCustomer(customer: Customer) {
    await this.client.customer.upsert({
      where: { id: customer.id },
      create: {
        id: customer.id,
        tenantId: customer.tenantId,
        code: customer.code,
        name: customer.name,
        phone: customer.phone,
        level: customer.level,
        enabled: customer.enabled,
        balanceAmount: customer.balance.amount,
        balanceCurrency: customer.balance.currency,
        creditLimitAmount: customer.creditLimit?.amount ?? null,
        creditLimitCurrency: customer.creditLimit?.currency ?? 'CNY',
      },
      update: {
        name: customer.name,
        phone: customer.phone,
        level: customer.level,
        enabled: customer.enabled,
        balanceAmount: customer.balance.amount,
        balanceCurrency: customer.balance.currency,
        creditLimitAmount: customer.creditLimit?.amount ?? null,
        creditLimitCurrency: customer.creditLimit?.currency ?? 'CNY',
      },
    });
  }

  async listLevelRules() {
    const rows = await this.client.levelRule.findMany({ orderBy: { minSpentAmount: 'asc' } });
    return rows.map(toLevelRule);
  }

  async saveLevelRule(rule: LevelRule) {
    await this.client.levelRule.upsert({
      where: { id: rule.id },
      create: {
        id: rule.id,
        tenantId: rule.tenantId,
        level: rule.level,
        minSpentAmount: rule.minSpent.amount,
        minSpentCurrency: rule.minSpent.currency,
      },
      update: {
        minSpentAmount: rule.minSpent.amount,
        minSpentCurrency: rule.minSpent.currency,
      },
    });
  }

  async listFollowups(params: PageQueryParams, query?: CustomerFollowupListQuery) {
    const where = query?.customerId ? { customerId: query.customerId } : {};
    const [rows, total] = await Promise.all([
      this.client.customerFollowup.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.customerFollowup.count({ where }),
    ]);
    return toPage(rows.map(toFollowup), total, params);
  }

  async findFollowup(id: string) {
    const row = await this.client.customerFollowup.findUnique({ where: { id } });
    return row ? toFollowup(row) : null;
  }

  async saveFollowup(followup: CustomerFollowup) {
    await this.client.customerFollowup.upsert({
      where: { id: followup.id },
      create: {
        id: followup.id,
        tenantId: followup.tenantId,
        customerId: followup.customerId,
        content: followup.content,
        nextAt: followup.nextAt ? new Date(followup.nextAt) : null,
        done: followup.done,
      },
      update: {
        content: followup.content,
        nextAt: followup.nextAt ? new Date(followup.nextAt) : null,
        done: followup.done,
      },
    });
  }

  async listBalanceTransactions(params: PageQueryParams, query: BalanceTransactionListQuery) {
    const where = { customerId: query.customerId };
    const [rows, total] = await Promise.all([
      this.client.customerBalanceTx.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.customerBalanceTx.count({ where }),
    ]);
    return toPage(rows.map(toBalanceTx), total, params);
  }

  async saveBalanceTransaction(tx: BalanceTransaction) {
    await this.client.customerBalanceTx.upsert({
      where: { id: tx.id },
      create: {
        id: tx.id,
        tenantId: tx.tenantId,
        customerId: tx.customerId,
        kind: tx.kind,
        amount: tx.amount.amount,
        amountCurrency: tx.amount.currency,
        balanceAfter: tx.balanceAfter.amount,
        balanceAfterCurrency: tx.balanceAfter.currency,
        remark: tx.remark,
      },
      update: {},
    });
  }

  async listOrders(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.salesOrder.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.salesOrder.count(),
    ]);
    return toPage(await Promise.all(rows.map((row) => this.hydrate(row))), total, params);
  }

  async listQuotations(params: PageQueryParams) {
    const [rows, total]: [QuotationRow[], number] = await Promise.all([
      this.client.quotation.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.quotation.count(),
    ]);
    return toPage(await Promise.all(rows.map((row) => this.hydrateQuotation(row))), total, params);
  }

  async listRmas(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.rma.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.rma.count(),
    ]);
    return toPage(rows.map(toRma), total, params);
  }

  async findRma(id: string) {
    const row = await this.client.rma.findUnique({ where: { id } });
    return row ? toRma(row) : null;
  }

  async saveRma(rma: Rma) {
    await this.client.rma.upsert({
      where: { id: rma.id },
      create: {
        id: rma.id,
        tenantId: rma.tenantId,
        rmaNo: rma.rmaNo,
        orderId: rma.orderId,
        skuId: rma.skuId,
        quantity: rma.quantity,
        reason: rma.reason,
        status: rma.status,
        refundAmount: rma.refundAmount.amount,
        currency: rma.refundAmount.currency,
        rejectReason: rma.rejectReason,
        createdAt: new Date(rma.createdAt),
        receivedAt: rma.receivedAt ? new Date(rma.receivedAt) : null,
      },
      update: { status: rma.status, rejectReason: rma.rejectReason, receivedAt: rma.receivedAt ? new Date(rma.receivedAt) : null },
    });
  }

  async listShipments(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.shipment.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.shipment.count(),
    ]);
    const lines = await this.client.shipmentLine.findMany({
      where: { shipmentId: { in: rows.map((r) => r.id) } },
    });
    const byShipment = new Map<string, typeof lines>();
    for (const l of lines) {
      const arr = byShipment.get(l.shipmentId) ?? [];
      arr.push(l);
      byShipment.set(l.shipmentId, arr);
    }
    return toPage(rows.map((r) => toShipment(r, byShipment.get(r.id) ?? [])), total, params);
  }

  async findShipment(id: string) {
    const row = await this.client.shipment.findUnique({ where: { id } });
    if (!row) return null;
    const lines = await this.client.shipmentLine.findMany({ where: { shipmentId: id } });
    return toShipment(row, lines);
  }

  async saveShipment(shipment: Shipment) {
    await this.client.shipment.upsert({
      where: { id: shipment.id },
      create: {
        id: shipment.id,
        tenantId: shipment.tenantId,
        shipmentNo: shipment.shipmentNo,
        orderId: shipment.orderId,
        orderNo: shipment.orderNo,
        status: shipment.status,
        carrier: shipment.carrier,
        trackingNo: shipment.trackingNo,
        createdAt: new Date(shipment.createdAt),
        shippedAt: shipment.shippedAt ? new Date(shipment.shippedAt) : null,
        deliveredAt: shipment.deliveredAt ? new Date(shipment.deliveredAt) : null,
      },
      update: {
        status: shipment.status,
        carrier: shipment.carrier,
        trackingNo: shipment.trackingNo,
        shippedAt: shipment.shippedAt ? new Date(shipment.shippedAt) : null,
        deliveredAt: shipment.deliveredAt ? new Date(shipment.deliveredAt) : null,
      },
    });
    // schema 未定义反向关系字段，行项单独写入（照抄 saveOrder 的做法）
    await this.client.shipmentLine.deleteMany({ where: { shipmentId: shipment.id } });
    await this.client.shipmentLine.createMany({
      data: shipment.lines.map((line) => ({
        id: randomUUID(),
        shipmentId: shipment.id,
        skuId: line.skuId,
        quantity: line.quantity,
        batchCode: line.batchCode,
      })),
    });
  }

  async listInvoices(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.invoice.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.invoice.count(),
    ]);
    return toPage(rows.map(toInvoice), total, params);
  }

  async findInvoice(id: string) {
    const row = await this.client.invoice.findUnique({ where: { id } });
    return row ? toInvoice(row) : null;
  }

  async saveInvoice(invoice: Invoice) {
    await this.client.invoice.upsert({
      where: { id: invoice.id },
      create: {
        id: invoice.id,
        tenantId: invoice.tenantId,
        invoiceNo: invoice.invoiceNo,
        orderId: invoice.orderId,
        orderNo: invoice.orderNo,
        customerId: invoice.customerId,
        amount: invoice.amount.amount,
        currency: invoice.amount.currency,
        type: invoice.type,
        title: invoice.title,
        status: invoice.status,
        createdAt: new Date(invoice.createdAt),
        issuedAt: invoice.issuedAt ? new Date(invoice.issuedAt) : null,
      },
      update: { status: invoice.status, issuedAt: invoice.issuedAt ? new Date(invoice.issuedAt) : null },
    });
  }

  async listReceiptVouchers(params: PageQueryParams) {
    const [rows, total]: [ReceiptVoucherRow[], number] = await Promise.all([
      this.client.receiptVoucher.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.receiptVoucher.count(),
    ]);
    return toPage(rows.map(toReceiptVoucher), total, params);
  }

  async findReceiptVoucher(id: string) {
    const row = await this.client.receiptVoucher.findUnique({ where: { id } });
    return row ? toReceiptVoucher(row) : null;
  }

  async saveReceiptVoucher(voucher: ReceiptVoucher) {
    await this.client.receiptVoucher.upsert({
      where: { id: voucher.id },
      create: {
        id: voucher.id,
        tenantId: voucher.tenantId,
        receiptNo: voucher.receiptNo,
        customerId: voucher.customerId ?? null,
        orderId: voucher.orderId ?? null,
        amount: voucher.amount.amount,
        currency: voucher.amount.currency,
        method: voucher.method,
        status: voucher.status,
        remark: voucher.remark ?? null,
        createdAt: new Date(voucher.createdAt),
        confirmedAt: voucher.confirmedAt ? new Date(voucher.confirmedAt) : null,
      },
      update: {
        status: voucher.status,
        confirmedAt: voucher.confirmedAt ? new Date(voucher.confirmedAt) : null,
      },
    });
  }

  async listPaymentVouchers(params: PageQueryParams) {
    const [rows, total]: [PaymentVoucherRow[], number] = await Promise.all([
      this.client.paymentVoucher.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.paymentVoucher.count(),
    ]);
    return toPage(rows.map(toPaymentVoucher), total, params);
  }

  async findPaymentVoucher(id: string) {
    const row = await this.client.paymentVoucher.findUnique({ where: { id } });
    return row ? toPaymentVoucher(row) : null;
  }

  async savePaymentVoucher(voucher: PaymentVoucher) {
    await this.client.paymentVoucher.upsert({
      where: { id: voucher.id },
      create: {
        id: voucher.id,
        tenantId: voucher.tenantId,
        paymentNo: voucher.paymentNo,
        supplierId: voucher.supplierId ?? null,
        purchaseOrderId: voucher.purchaseOrderId ?? null,
        amount: voucher.amount.amount,
        currency: voucher.amount.currency,
        method: voucher.method,
        status: voucher.status,
        remark: voucher.remark ?? null,
        createdAt: new Date(voucher.createdAt),
        confirmedAt: voucher.confirmedAt ? new Date(voucher.confirmedAt) : null,
      },
      update: {
        status: voucher.status,
        confirmedAt: voucher.confirmedAt ? new Date(voucher.confirmedAt) : null,
      },
    });
  }

  async listAllocations(params: PageQueryParams, query?: AllocationListQuery) {
    const where = {
      ...(query?.docId ? { docId: query.docId } : {}),
      ...(query?.docType ? { docType: query.docType } : {}),
      ...(query?.orderId ? { orderId: query.orderId } : {}),
    };
    const [rows, total]: [AllocationRow[], number] = await Promise.all([
      this.client.allocation.findMany({ where, orderBy: { createdAt: query?.order ?? 'desc' }, ...pageArgs(params) }),
      this.client.allocation.count({ where }),
    ]);
    return toPage(rows.map(toAllocation), total, params);
  }

  async saveAllocation(allocation: Allocation) {
    await this.client.allocation.upsert({
      where: { id: allocation.id },
      create: {
        id: allocation.id,
        tenantId: allocation.tenantId,
        docType: allocation.docType,
        docId: allocation.docId,
        orderId: allocation.orderId,
        amount: allocation.amount.amount,
        currency: allocation.amount.currency,
        createdAt: new Date(allocation.createdAt),
      },
      update: {},
    });
  }

  async deleteAllocation(id: string) {
    await this.client.allocation.delete({ where: { id } });
  }

  async listTransfers(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.transfer.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.transfer.count(),
    ]);
    return toPage(rows.map(toTransfer), total, params);
  }

  async findTransfer(id: string) {
    const row = await this.client.transfer.findUnique({ where: { id } });
    return row ? toTransfer(row) : null;
  }

  async saveTransfer(transfer: Transfer) {
    await this.client.transfer.upsert({
      where: { id: transfer.id },
      create: {
        id: transfer.id,
        tenantId: transfer.tenantId,
        transferNo: transfer.transferNo,
        skuId: transfer.skuId,
        fromLocation: transfer.fromLocation,
        toLocation: transfer.toLocation,
        quantity: transfer.quantity,
        status: transfer.status,
        batchCode: transfer.batchCode,
        rejectReason: transfer.rejectReason,
        createdAt: new Date(transfer.createdAt),
        completedAt: transfer.completedAt ? new Date(transfer.completedAt) : null,
      },
      update: { status: transfer.status, batchCode: transfer.batchCode, rejectReason: transfer.rejectReason, completedAt: transfer.completedAt ? new Date(transfer.completedAt) : null },
    });
  }

  async listStocktakes(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.stocktake.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.stocktake.count(),
    ]);
    return toPage(rows.map(toStocktake), total, params);
  }

  async findStocktake(id: string) {
    const row = await this.client.stocktake.findUnique({ where: { id } });
    return row ? toStocktake(row) : null;
  }

  async saveStocktake(stocktake: Stocktake) {
    await this.client.stocktake.upsert({
      where: { id: stocktake.id },
      create: {
        id: stocktake.id,
        tenantId: stocktake.tenantId,
        stocktakeNo: stocktake.stocktakeNo,
        lotId: stocktake.lotId,
        skuId: stocktake.skuId,
        countedQty: stocktake.countedQty,
        systemQty: stocktake.systemQty,
        difference: stocktake.difference,
        status: stocktake.status,
        createdAt: new Date(stocktake.createdAt),
        confirmedAt: stocktake.confirmedAt ? new Date(stocktake.confirmedAt) : null,
      },
      update: { status: stocktake.status, confirmedAt: stocktake.confirmedAt ? new Date(stocktake.confirmedAt) : null },
    });
  }

  async listApprovalRules() {
    const rows = await this.client.approvalRule.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map(toApprovalRule);
  }

  async findApprovalRule(id: string) {
    const row = await this.client.approvalRule.findUnique({ where: { id } });
    return row ? toApprovalRule(row) : null;
  }

  async saveApprovalRule(rule: ApprovalRule) {
    await this.client.approvalRule.upsert({
      where: { id: rule.id },
      create: {
        id: rule.id,
        tenantId: rule.tenantId,
        docType: rule.docType,
        thresholdAmount: rule.thresholdAmount.amount,
        thresholdCurrency: rule.thresholdAmount.currency,
        approverRole: rule.approverRole,
        levels: rule.levels,
        enabled: rule.enabled,
        createdAt: new Date(rule.createdAt),
        updatedAt: new Date(rule.updatedAt),
      },
      update: {
        thresholdAmount: rule.thresholdAmount.amount,
        thresholdCurrency: rule.thresholdAmount.currency,
        approverRole: rule.approverRole,
        levels: rule.levels,
        enabled: rule.enabled,
        updatedAt: new Date(rule.updatedAt),
      },
    });
  }

  async listApprovalInstances(params: PageQueryParams, query?: ApprovalInstanceListQuery) {
    const where = {
      ...(query?.docType ? { docType: query.docType } : {}),
      ...(query?.docId ? { docId: query.docId } : {}),
      ...(query?.status ? { status: query.status } : {}),
    };
    const [rows, total]: [ApprovalInstanceRow[], number] = await Promise.all([
      this.client.approvalInstance.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.approvalInstance.count({ where }),
    ]);
    return toPage(rows.map(toApprovalInstance), total, params);
  }

  async findApprovalInstance(id: string) {
    const row: ApprovalInstanceRow | null = await this.client.approvalInstance.findUnique({ where: { id } });
    return row ? toApprovalInstance(row) : null;
  }

  async findPendingApprovalInstance(docType: ApprovalInstance['docType'], docId: string) {
    const row: ApprovalInstanceRow | null = await this.client.approvalInstance.findFirst({
      where: { docType, docId, status: 'pending' },
      orderBy: { createdAt: 'desc' },
    });
    return row ? toApprovalInstance(row) : null;
  }

  async saveApprovalInstance(instance: ApprovalInstance) {
    await this.client.approvalInstance.upsert({
      where: { id: instance.id },
      create: {
        id: instance.id,
        tenantId: instance.tenantId,
        ruleId: instance.ruleId,
        docType: instance.docType,
        docId: instance.docId,
        docNo: instance.docNo,
        amount: instance.amount.amount,
        currency: instance.amount.currency,
        status: instance.status,
        currentLevel: instance.currentLevel,
        totalLevels: instance.totalLevels,
        levels: instance.levels,
        createdAt: new Date(instance.createdAt),
        updatedAt: new Date(instance.updatedAt),
        decidedAt: instance.decidedAt ? new Date(instance.decidedAt) : null,
      },
      update: {
        status: instance.status,
        currentLevel: instance.currentLevel,
        totalLevels: instance.totalLevels,
        levels: instance.levels,
        updatedAt: new Date(instance.updatedAt),
        decidedAt: instance.decidedAt ? new Date(instance.decidedAt) : null,
      },
    });
  }

  async listApprovalRecords(params: PageQueryParams, query?: ApprovalRecordListQuery) {
    const where = {
      ...(query?.instanceId ? { instanceId: query.instanceId } : {}),
      ...(query?.docType ? { docType: query.docType } : {}),
      ...(query?.docId ? { docId: query.docId } : {}),
    };
    const [rows, total]: [ApprovalRecordRow[], number] = await Promise.all([
      this.client.approvalRecord.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { level: 'asc' }],
        ...pageArgs(params),
      }),
      this.client.approvalRecord.count({ where }),
    ]);
    return toPage(rows.map(toApprovalRecord), total, params);
  }

  async saveApprovalRecord(record: ApprovalRecord) {
    await this.client.approvalRecord.upsert({
      where: { id: record.id },
      create: {
        id: record.id,
        tenantId: record.tenantId,
        instanceId: record.instanceId,
        docType: record.docType,
        docId: record.docId,
        level: record.level,
        action: record.action,
        actorUsername: record.actorUsername,
        actorRoles: record.actorRoles,
        comment: record.comment,
        createdAt: new Date(record.createdAt),
      },
      update: {},
    });
  }

  /** 单租户演示：按 role 读写，与 listApprovalRules 不按租户过滤的口径一致 */
  async listRolePermissions(role: Role) {
    const rows = await this.client.rolePermission.findMany({ where: { role }, orderBy: { permission: 'asc' } });
    return rows.map(toRolePermission);
  }

  async saveRolePermissions(role: Role, rows: RolePermission[]) {
    const ops = [
      this.client.rolePermission.deleteMany({ where: { role } }),
      ...rows.map((r) =>
        this.client.rolePermission.create({
          data: {
            id: r.id,
            tenantId: r.tenantId,
            role: r.role,
            permission: r.permission,
            granted: r.granted,
            createdAt: new Date(r.createdAt),
            updatedAt: new Date(r.updatedAt),
          },
        }),
      ),
    ];
    // client 可能是事务内句柄 TransactionClient（无 $transaction），与 runInTransaction 同口径处理
    if ('$transaction' in this.client) {
      await this.client.$transaction(ops);
    } else {
      for (const op of ops) await op;
    }
  }

  async listExchanges(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.exchange.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.exchange.count(),
    ]);
    return toPage(rows.map(toExchange), total, params);
  }

  async findExchange(id: string) {
    const row = await this.client.exchange.findUnique({ where: { id } });
    return row ? toExchange(row) : null;
  }

  async saveExchange(exchange: Exchange) {
    await this.client.exchange.upsert({
      where: { id: exchange.id },
      create: {
        id: exchange.id,
        tenantId: exchange.tenantId,
        exchangeNo: exchange.exchangeNo,
        orderId: exchange.orderId,
        returnSkuId: exchange.returnSkuId,
        returnQty: exchange.returnQty,
        exchangeSkuId: exchange.exchangeSkuId,
        exchangeQty: exchange.exchangeQty,
        diffAmount: exchange.diffAmount?.amount ?? null,
        diffCurrency: exchange.diffAmount?.currency ?? 'CNY',
        status: exchange.status,
        rejectReason: exchange.rejectReason,
        createdAt: new Date(exchange.createdAt),
        receivedAt: exchange.receivedAt ? new Date(exchange.receivedAt) : null,
        exchangedAt: exchange.exchangedAt ? new Date(exchange.exchangedAt) : null,
      },
      update: {
        status: exchange.status,
        rejectReason: exchange.rejectReason,
        receivedAt: exchange.receivedAt ? new Date(exchange.receivedAt) : null,
        exchangedAt: exchange.exchangedAt ? new Date(exchange.exchangedAt) : null,
      },
    });
  }

  /** 审计列表：createdAt 倒序；entity 精确过滤、action 子串过滤，与 InMemory 适配器同口径 */
  async listAuditEvents(params: AuditEventListQuery) {
    const where = {
      ...(params.entity ? { targetType: params.entity } : {}),
      ...(params.action ? { action: { contains: params.action } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.client.auditEvent.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.auditEvent.count({ where }),
    ]);
    return toPage(rows.map(toAuditEvent), total, params);
  }

  async findAuditEvent(id: string) {
    const row = await this.client.auditEvent.findUnique({ where: { id } });
    return row ? toAuditEvent(row) : null;
  }

  async saveAuditEvent(event: AuditEvent) {
    await this.client.auditEvent.upsert({
      where: { id: event.id },
      create: {
        id: event.id,
        tenantId: event.tenantId,
        actorId: event.actorId,
        action: event.action,
        targetType: event.targetType,
        targetId: event.targetId,
        payload: event.payload ?? Prisma.JsonNull,
        createdAt: new Date(event.createdAt),
      },
      update: {
        action: event.action,
        targetType: event.targetType,
        targetId: event.targetId,
        payload: event.payload ?? Prisma.JsonNull,
      },
    });
  }

  async listPurchaseOrders(params: PageQueryParams) {
    const [rows, total] = await Promise.all([
      this.client.purchaseOrder.findMany({ orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.purchaseOrder.count(),
    ]);
    return toPage(await Promise.all(rows.map((row) => this.hydratePurchaseOrder(row))), total, params);
  }

  async findPurchaseOrder(id: string) {
    const row = await this.client.purchaseOrder.findUnique({ where: { id } });
    return row ? this.hydratePurchaseOrder(row) : null;
  }

  async savePurchaseOrder(order: PurchaseOrder) {
    await this.client.purchaseOrder.upsert({
      where: { id: order.id },
      create: {
        id: order.id,
        tenantId: order.tenantId,
        orderNo: order.orderNo,
        supplierId: order.supplierId,
        status: order.status,
        amount: order.total.amount,
        currency: order.total.currency,
        rejectReason: order.rejectReason,
        createdAt: new Date(order.createdAt),
      },
      update: { status: order.status, amount: order.total.amount, rejectReason: order.rejectReason },
    });
    // schema 未定义反向关系字段，行项单独写入（事务超时已放宽到 20s）
    await this.client.purchaseOrderLine.deleteMany({ where: { orderId: order.id } });
    await this.client.purchaseOrderLine.createMany({
      data: order.lines.map((line) => ({
        id: line.id,
        orderId: order.id,
        skuId: line.skuId,
        quantity: line.quantity,
        receivedQty: line.receivedQty,
        unitAmount: line.unitPrice.amount,
        currency: line.unitPrice.currency,
      })),
    });
  }

  async listReceipts(params: PageQueryParams, query?: GoodsReceiptListQuery) {
    const where = query?.purchaseOrderId ? { purchaseOrderId: query.purchaseOrderId } : {};
    const [rows, total] = await Promise.all([
      this.client.goodsReceipt.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(params) }),
      this.client.goodsReceipt.count({ where }),
    ]);
    return toPage(await Promise.all(rows.map((row) => this.hydrateReceipt(row))), total, params);
  }

  async findReceipt(id: string) {
    const row = await this.client.goodsReceipt.findUnique({ where: { id } });
    return row ? this.hydrateReceipt(row) : null;
  }

  async saveReceipt(receipt: GoodsReceipt) {
    await this.client.goodsReceipt.upsert({
      where: { id: receipt.id },
      create: {
        id: receipt.id,
        tenantId: receipt.tenantId,
        receiptNo: receipt.receiptNo,
        purchaseOrderId: receipt.purchaseOrderId,
        orderNo: receipt.orderNo,
        status: receipt.status ?? 'posted',
        receivedAt: new Date(receipt.receivedAt),
        createdAt: new Date(receipt.createdAt),
      },
      // 作废走 saveReceipt 回写 status（Wave 0 只铺数据层，作废逻辑见后续波次）
      update: { status: receipt.status ?? 'posted' },
    });
    await this.client.goodsReceiptLine.deleteMany({ where: { receiptId: receipt.id } });
    await this.client.goodsReceiptLine.createMany({
      data: receipt.lines.map((line) => ({
        id: line.id,
        receiptId: receipt.id,
        skuId: line.skuId,
        quantity: line.quantity,
        batchCode: line.batchCode,
      })),
    });
  }

  async findOrder(id: string) {
    const row = await this.client.salesOrder.findUnique({ where: { id } });
    return row ? this.hydrate(row) : null;
  }

  async findQuotation(id: string) {
    const row = await this.client.quotation.findUnique({ where: { id } });
    return row ? this.hydrateQuotation(row) : null;
  }

  /** 会计凭证列表：过滤与 InMemory 同口径；createdAt 倒序、id 次序（确定排序） */
  async listVouchers(params: PageQueryParams, query?: VoucherListQuery) {
    const kw = params.search?.trim();
    const where = {
      ...(query?.status ? { status: query.status } : {}),
      ...(query?.sourceType ? { sourceType: query.sourceType } : {}),
      ...(query?.sourceId ? { sourceId: query.sourceId } : {}),
      ...(query?.sourceEvent ? { sourceEvent: query.sourceEvent } : {}),
      ...(kw
        ? {
            OR: [
              { voucherNo: { contains: kw, mode: 'insensitive' as const } },
              { summary: { contains: kw, mode: 'insensitive' as const } },
              { sourceNo: { contains: kw, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [rows, total]: [AccountingVoucherRow[], number] = await Promise.all([
      this.client.accountingVoucher.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...pageArgs(params),
      }),
      this.client.accountingVoucher.count({ where }),
    ]);
    const lines: AccountingVoucherLineRow[] = await this.client.accountingVoucherLine.findMany({
      where: { voucherId: { in: rows.map((r) => r.id) } },
      orderBy: { sort: 'asc' },
    });
    const byVoucher = new Map<string, AccountingVoucherLineRow[]>();
    for (const line of lines) {
      const arr = byVoucher.get(line.voucherId) ?? [];
      arr.push(line);
      byVoucher.set(line.voucherId, arr);
    }
    return toPage(rows.map((r) => toAccountingVoucher(r, byVoucher.get(r.id) ?? [])), total, params);
  }

  async findVoucher(id: string) {
    const row: AccountingVoucherRow | null = await this.client.accountingVoucher.findUnique({
      where: { id },
    });
    if (!row) return null;
    const lines: AccountingVoucherLineRow[] = await this.client.accountingVoucherLine.findMany({
      where: { voucherId: id },
      orderBy: { sort: 'asc' },
    });
    return toAccountingVoucher(row, lines);
  }

  async saveVoucher(voucher: AccountingVoucher) {
    const data = {
      tenantId: voucher.tenantId,
      voucherNo: voucher.voucherNo,
      voucherDate: new Date(`${voucher.voucherDate}T00:00:00.000Z`),
      summary: voucher.summary,
      sourceType: voucher.sourceType,
      sourceId: voucher.sourceId,
      sourceNo: voucher.sourceNo,
      sourceEvent: voucher.sourceEvent,
      status: voucher.status,
      totalDebit: voucher.totalDebit.amount,
      totalCredit: voucher.totalCredit.amount,
      currency: voucher.totalDebit.currency,
      maker: voucher.maker,
      approver: voucher.approver,
      poster: voucher.poster,
      reversalOfId: voucher.reversalOfId,
      reversedById: voucher.reversedById,
      createdAt: new Date(voucher.createdAt),
      updatedAt: new Date(voucher.updatedAt),
    };
    await this.client.accountingVoucher.upsert({
      where: { id: voucher.id },
      create: { id: voucher.id, ...data },
      update: data,
    });
    // schema 未定义反向关系字段，行项单独写入（照抄 saveOrder 的做法）
    await this.client.accountingVoucherLine.deleteMany({ where: { voucherId: voucher.id } });
    await this.client.accountingVoucherLine.createMany({
      data: voucher.lines.map((line, index) => ({
        id: line.id,
        voucherId: voucher.id,
        accountCode: line.accountCode,
        accountName: line.accountName,
        debit: line.debit.amount,
        credit: line.credit.amount,
        currency: line.debit.currency,
        summary: line.summary ?? null,
        sort: index,
      })),
    });
  }

  /** 用交互式事务保证「占库存 + 建订单」原子性；回调拿到事务内句柄 */
  async runInTransaction<T>(fn: (tx: DatabasePort) => Promise<T>): Promise<T> {
    if (!('$transaction' in this.client)) return fn(this);
    return this.client.$transaction(async (tx) => fn(new PrismaDatabase(tx)), {
      maxWait: 10_000,
      timeout: 20_000,
    });
  }

  private async hydrate(row: {
    id: string;
    tenantId: string;
    orderNo: string;
    customerId: string | null;
    status: string;
    amount: number;
    currency: string;
    createdAt: Date;
  }): Promise<SalesOrder> {
    const lines = await this.client.orderLine.findMany({ where: { orderId: row.id } });
    return {
      id: row.id,
      tenantId: row.tenantId,
      orderNo: row.orderNo,
      ...(row.customerId ? { customerId: row.customerId } : {}),
      status: row.status as SalesOrder['status'],
      lines: lines.map(
        (line): OrderLine => ({
          id: line.id,
          skuId: line.skuId,
          quantity: line.quantity,
          unitPrice: { amount: line.unitAmount, currency: line.currency },
        }),
      ),
      total: { amount: row.amount, currency: row.currency },
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async hydrateQuotation(row: QuotationRow): Promise<Quotation> {
    const lines: QuotationLineRow[] = await this.client.quotationLine.findMany({ where: { quotationId: row.id } });
    return {
      id: row.id,
      tenantId: row.tenantId,
      quotationNo: row.quotationNo,
      ...(row.customerId ? { customerId: row.customerId } : {}),
      status: row.status as Quotation['status'],
      validUntil: row.validUntil ? row.validUntil.toISOString() : null,
      lines: lines.map(
        (line): QuotationLine => ({
          id: line.id,
          skuId: line.skuId,
          quantity: line.quantity,
          unitPrice: { amount: line.unitAmount, currency: line.currency },
        }),
      ),
      total: { amount: row.amount, currency: row.currency },
      ...(row.convertedOrderId ? { convertedOrderId: row.convertedOrderId } : {}),
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async hydratePurchaseOrder(row: {
    id: string;
    tenantId: string;
    orderNo: string;
    supplierId: string;
    status: string;
    amount: number;
    currency: string;
    rejectReason: string | null;
    createdAt: Date;
  }): Promise<PurchaseOrder> {
    const lines = await this.client.purchaseOrderLine.findMany({ where: { orderId: row.id } });
    return {
      id: row.id,
      tenantId: row.tenantId,
      orderNo: row.orderNo,
      supplierId: row.supplierId,
      status: row.status as PurchaseOrder['status'],
      lines: lines.map(
        (line): PurchaseOrderLine => ({
          id: line.id,
          skuId: line.skuId,
          quantity: line.quantity,
          receivedQty: line.receivedQty,
          unitPrice: { amount: line.unitAmount, currency: line.currency },
        }),
      ),
      total: { amount: row.amount, currency: row.currency },
      rejectReason: row.rejectReason,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async hydrateReceipt(row: {
    id: string;
    tenantId: string;
    receiptNo: string;
    purchaseOrderId: string;
    orderNo: string;
    status?: string | null;
    receivedAt: Date;
    createdAt: Date;
  }): Promise<GoodsReceipt> {
    const lines = await this.client.goodsReceiptLine.findMany({ where: { receiptId: row.id } });
    return {
      id: row.id,
      tenantId: row.tenantId,
      receiptNo: row.receiptNo,
      purchaseOrderId: row.purchaseOrderId,
      orderNo: row.orderNo,
      status: (row.status as GoodsReceipt['status'] | null | undefined) ?? 'posted',
      lines: lines.map((line) => ({
        id: line.id,
        skuId: line.skuId,
        quantity: line.quantity,
        batchCode: line.batchCode,
      })),
      receivedAt: row.receivedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  }
}
