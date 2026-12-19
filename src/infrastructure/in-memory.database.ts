import { Injectable } from '@nestjs/common';
import type {
  AccountingVoucher,
  Allocation,
  ApprovalInstance,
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
  PageQueryParams,
  PaymentVoucher,
  PriceList,
  PriceTier,
  PriceTierListQuery,
  Principal,
  PurchaseOrder,
  Quotation,
  ReceiptVoucher,
  Rma,
  Role,
  RolePermission,
  SalesOrder,
  Shipment,
  Sku,
  Spu,
  StockReservation,
  Stocktake,
  Supplier,
  Transfer,
  UpdateLotRequest,
  Warehouse,
} from '@erp/contracts';
import { DEFAULT_LOCATION } from '@erp/contracts';
import {
  DatabasePort,
  type AllocationListQuery,
  type ApprovalInstanceListQuery,
  type ApprovalRecordListQuery,
  type Page,
  type StockReservationListQuery,
  type VoucherListQuery,
} from '../domain/ports';
import { compareLotOrder } from '../domain/expiry';
import { TENANT_ID } from '../domain/tenant';

interface State {
  credentials: Record<string, string>;
  principals: Principal[];
  spus: Spu[];
  skus: Sku[];
  prices: PriceList[];
  priceTiers: PriceTier[];
  categories: Category[];
  warehouses: Warehouse[];
  lots: InventoryLot[];
  reservations: StockReservation[];
  orders: SalesOrder[];
  quotations: Quotation[];
  suppliers: Supplier[];
  purchaseOrders: PurchaseOrder[];
  receipts: GoodsReceipt[];
  customers: Customer[];
  levelRules: LevelRule[];
  followups: CustomerFollowup[];
  balanceTxs: BalanceTransaction[];
  rmas: Rma[];
  exchanges: Exchange[];
  shipments: Shipment[];
  invoices: Invoice[];
  receiptVouchers: ReceiptVoucher[];
  paymentVouchers: PaymentVoucher[];
  allocations: Allocation[];
  transfers: Transfer[];
  stocktakes: Stocktake[];
  approvalRules: ApprovalRule[];
  approvalInstances: ApprovalInstance[];
  approvalRecords: ApprovalRecord[];
  rolePermissions: RolePermission[];
  auditEvents: AuditEvent[];
  vouchers: AccountingVoucher[];
}

const spuId = '00000000-0000-4000-8000-000000000100';
const skuA = '00000000-0000-4000-8000-000000000101';
const skuB = '00000000-0000-4000-8000-000000000102';

function seed(): State {
  const principals: Principal[] = [
    { id: '00000000-0000-4000-8000-000000000011', tenantId: TENANT_ID, username: 'admin', displayName: '管理员', roles: ['admin'] },
    { id: '00000000-0000-4000-8000-000000000012', tenantId: TENANT_ID, username: 'sales', displayName: '销售', roles: ['sales'] },
    { id: '00000000-0000-4000-8000-000000000013', tenantId: TENANT_ID, username: 'viewer', displayName: '只读', roles: ['readonly'] },
  ];
  const spus: Spu[] = [
    { id: spuId, tenantId: TENANT_ID, name: '云智物标准套件', categoryCode: 'SOFTWARE', description: '演示商品，数据全部虚构', enabled: true },
  ];
  const skus: Sku[] = [
    { id: skuA, spuId, code: 'SKU-001', spec: '标准版', unit: '套', enabled: true, cost: { amount: 12000, currency: 'CNY' } },
    { id: skuB, spuId, code: 'SKU-002', spec: '专业版', unit: '套', enabled: true, cost: { amount: 18000, currency: 'CNY' } },
  ];
  const prices: PriceList[] = [
    { id: '00000000-0000-4000-8000-000000000301', skuId: skuA, channelCode: 'DIRECT', price: { amount: 19900, currency: 'CNY' }, effectiveFrom: '2026-01-01T00:00:00.000Z' },
    { id: '00000000-0000-4000-8000-000000000302', skuId: skuB, channelCode: 'DIRECT', price: { amount: 29900, currency: 'CNY' }, effectiveFrom: '2026-01-01T00:00:00.000Z' },
  ];
  // 种子批次 expiryDate 一律 null（无期限）：写死临期日期会随时间变过期，
  // 临期/过期演示靠管理端 PATCH /inventory/lots/:id 补录到期日。
  const lots: InventoryLot[] = [
    { id: '00000000-0000-4000-8000-000000000201', tenantId: TENANT_ID, skuId: skuA, batchCode: 'BATCH-001', location: DEFAULT_LOCATION, availableQty: 100, reservedQty: 0, totalQty: 100, expiryDate: null, shelfPosition: null },
    { id: '00000000-0000-4000-8000-000000000202', tenantId: TENANT_ID, skuId: skuB, batchCode: 'BATCH-002', location: '华东仓', availableQty: 50, reservedQty: 0, totalQty: 50, expiryDate: null, shelfPosition: null },
  ];
  /**
   * 演示退货单：与 Prisma seed / admin 演示兜底同口径（RMA-DEMO-001、SKU-001 ×1、¥199、待审核）。
   * InMemory 种子里没有销售订单，orderId 用固定演示值，仅供列表与待办/流水派生展示。
   */
  const rmas: Rma[] = [
    { id: '00000000-0000-4000-8000-000000000902', tenantId: TENANT_ID, rmaNo: 'RMA-DEMO-001', orderId: '00000000-0000-4000-8000-000000000901', skuId: skuA, quantity: 1, reason: '质量问题', status: 'requested', refundAmount: { amount: 19900, currency: 'CNY' }, rejectReason: null, createdAt: '2026-11-16T00:00:00.000Z', receivedAt: null },
  ];
  /**
   * 演示调拨与盘点：与 Prisma seed / admin 演示兜底同口径（TRF-DEMO-001 主仓→华东仓 ×5 草稿待提交；
   * STK-DEMO-001 针对 BATCH-001 实盘 100、系统 100、差异 0 待确认）。数量与种子批次一致，未动 lots。
   */
  const transfers: Transfer[] = [
    { id: '00000000-0000-4000-8000-000000000903', tenantId: TENANT_ID, transferNo: 'TRF-DEMO-001', skuId: skuA, fromLocation: DEFAULT_LOCATION, toLocation: '华东仓', quantity: 5, status: 'draft', batchCode: null, rejectReason: null, createdAt: '2026-11-16T00:00:00.000Z', completedAt: null },
  ];
  const stocktakes: Stocktake[] = [
    { id: '00000000-0000-4000-8000-000000000904', tenantId: TENANT_ID, stocktakeNo: 'STK-DEMO-001', lotId: '00000000-0000-4000-8000-000000000201', skuId: skuA, countedQty: 100, systemQty: 100, difference: 0, status: 'draft', createdAt: '2026-11-16T00:00:00.000Z', confirmedAt: null },
  ];
  /** 演示分类树：根“软件”下挂两个子分类，与种子 SPU 的 categoryCode 对应 */
  const categories: Category[] = [
    { id: '00000000-0000-4000-8000-000000000603', tenantId: TENANT_ID, code: 'SOFTWARE', name: '软件', parentId: null, sort: 0, enabled: true },
    { id: '00000000-0000-4000-8000-000000000604', tenantId: TENANT_ID, code: 'SOFTWARE-STD', name: '标准套件', parentId: '00000000-0000-4000-8000-000000000603', sort: 0, enabled: true },
    { id: '00000000-0000-4000-8000-000000000605', tenantId: TENANT_ID, code: 'SOFTWARE-PRO', name: '专业套件', parentId: '00000000-0000-4000-8000-000000000603', sort: 1, enabled: true },
  ];
  /** 演示仓库档案：与种子批次 location 值一致 */
  const warehouses: Warehouse[] = [
    { id: '00000000-0000-4000-8000-000000000601', tenantId: TENANT_ID, code: '主仓', name: '主仓', enabled: true },
    { id: '00000000-0000-4000-8000-000000000602', tenantId: TENANT_ID, code: '华东仓', name: '华东仓', enabled: true },
  ];
  /** 演示等级规则：与 Prisma 迁移种子同口径（普通 ¥0 / VIP ¥1000） */
  const levelRules: LevelRule[] = [
    { id: '00000000-0000-4000-8000-000000000501', tenantId: TENANT_ID, level: 'regular', minSpent: { amount: 0, currency: 'CNY' } },
    { id: '00000000-0000-4000-8000-000000000502', tenantId: TENANT_ID, level: 'vip', minSpent: { amount: 100000, currency: 'CNY' } },
  ];
  /** 演示审批规则：与 Prisma 迁移种子同口径（采购单 ≥ ¥10,000 需管理员审批） */
  const approvalRules: ApprovalRule[] = [
    { id: '00000000-0000-4000-8000-000000000701', tenantId: TENANT_ID, docType: 'purchase_order', thresholdAmount: { amount: 1000000, currency: 'CNY' }, approverRole: 'admin', levels: [{ approverRole: 'admin' }], enabled: true, createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z' },
  ];
  return {
    credentials: { admin: 'demo1234', sales: 'demo1234', viewer: 'demo1234' },
    principals,
    spus,
    skus,
    prices,
    priceTiers: [],
    categories,
    warehouses,
    lots,
    // 种子批次 reserved=0，不预置占用明细（与 Prisma seed 同口径）
    reservations: [],
    orders: [],
    quotations: [],
    suppliers: [],
    purchaseOrders: [],
    receipts: [],
    customers: [],
    levelRules,
    followups: [],
    balanceTxs: [],
    rmas,
    exchanges: [],
    shipments: [],
    invoices: [],
    receiptVouchers: [],
    paymentVouchers: [],
    allocations: [],
    transfers,
    stocktakes,
    approvalRules,
    approvalInstances: [],
    approvalRecords: [],
    rolePermissions: [],
    auditEvents: [],
    // 总账凭证不预置种子：演示凭证由业务事件真实生成，余额表与业务口径天然对上
    vouchers: [],
  };
}

/** 内存分页：对已有数组切片 + total，与 HTTP 响应形状一致 */
function pageOf<T>(all: T[], params: PageQueryParams): Page<T> {
  const start = (params.page - 1) * params.pageSize;
  return { items: all.slice(start, start + params.pageSize), total: all.length, page: params.page, pageSize: params.pageSize };
}

/** 审批三表的深拷贝（levels / amount / actorRoles 都是嵌套结构，浅拷贝会串改内部状态） */
function copyApprovalRule(rule: ApprovalRule): ApprovalRule {
  return {
    ...rule,
    thresholdAmount: { ...rule.thresholdAmount },
    levels: rule.levels.map((l) => ({ ...l })),
  };
}

function copyApprovalInstance(instance: ApprovalInstance): ApprovalInstance {
  return {
    ...instance,
    amount: { ...instance.amount },
    levels: instance.levels.map((l) => ({ ...l })),
  };
}

function copyApprovalRecord(record: ApprovalRecord): ApprovalRecord {
  return { ...record, actorRoles: [...record.actorRoles] };
}

/** 客户深拷贝（totalSpent / balance / creditLimit 都是嵌套 Money，浅拷贝会串改内部状态；种子客户为空，新建客户 creditLimit 缺省 null 由 CustomerService 保证） */
function copyCustomer(customer: Customer): Customer {
  return {
    ...customer,
    totalSpent: { ...customer.totalSpent },
    balance: { ...customer.balance },
    creditLimit: customer.creditLimit ? { ...customer.creditLimit } : null,
  };
}

/** 会计凭证深拷贝（lines / totalDebit / totalCredit 都是嵌套结构，浅拷贝会串改内部状态） */
function copyVoucher(voucher: AccountingVoucher): AccountingVoucher {
  return {
    ...voucher,
    lines: voucher.lines.map((l) => ({ ...l, debit: { ...l.debit }, credit: { ...l.credit } })),
    totalDebit: { ...voucher.totalDebit },
    totalCredit: { ...voucher.totalCredit },
  };
}

/** 演示适配器：无外部依赖，可离线运行；生产适配器用 Prisma 实现同一端口 */
@Injectable()
export class InMemoryDatabase extends DatabasePort {
  private state: State = seed();

  /** 一律返回副本，防止调用方绕过仓储直接修改内部状态 */
  async findPrincipalByUsername(username: string) {
    const found = this.state.principals.find((p) => p.username === username);
    return found ? { ...found } : null;
  }
  /** 演示适配器存明文口令；Prisma 适配器存 bcrypt hash */
  async findPasswordHash(username: string) {
    return username in this.state.credentials ? this.state.credentials[username] ?? null : null;
  }
  async findPrincipal(id: string) {
    const found = this.state.principals.find((p) => p.id === id);
    return found ? { ...found } : null;
  }
  async savePrincipal(principal: Principal, passwordHash: string) {
    const i = this.state.principals.findIndex((p) => p.id === principal.id);
    if (i >= 0) this.state.principals[i] = { ...principal };
    else this.state.principals.push({ ...principal });
    this.state.credentials[principal.username] = passwordHash;
  }
  async listPrincipals(params: PageQueryParams) {
    const sorted = [...this.state.principals].sort((a, b) => a.username.localeCompare(b.username));
    return pageOf(sorted.map((p) => ({ ...p })), params);
  }
  async listSpus(params: PageQueryParams) {
    const sorted = [...this.state.spus].sort((a, b) => a.name.localeCompare(b.name));
    return pageOf(sorted.map((s) => ({ ...s })), params);
  }
  async findSpu(id: string) {
    const found = this.state.spus.find((s) => s.id === id);
    return found ? { ...found } : null;
  }
  async saveSpu(spu: Spu) {
    const i = this.state.spus.findIndex((s) => s.id === spu.id);
    const copy = { ...spu };
    if (i >= 0) this.state.spus[i] = copy;
    else this.state.spus.push(copy);
  }
  async listSkus(params: PageQueryParams) {
    const sorted = [...this.state.skus].sort((a, b) => a.code.localeCompare(b.code));
    return pageOf(sorted.map((s) => ({ ...s })), params);
  }
  async findSku(id: string) {
    const found = this.state.skus.find((s) => s.id === id);
    return found ? { ...found } : null;
  }
  async saveSku(sku: Sku) {
    const i = this.state.skus.findIndex((s) => s.id === sku.id);
    const copy = { ...sku };
    if (i >= 0) this.state.skus[i] = copy;
    else this.state.skus.push(copy);
  }
  /** 与 Prisma 适配器同口径：取未截止记录中生效最晚的一条 */
  async findPriceBySku(skuId: string) {
    const found = this.state.prices
      .filter((p) => p.skuId === skuId && !p.effectiveTo)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
    return found ? { ...found } : null;
  }
  async listPrices(params: PageQueryParams) {
    const sorted = [...this.state.prices].sort(
      (a, b) => a.skuId.localeCompare(b.skuId) || b.effectiveFrom.localeCompare(a.effectiveFrom),
    );
    return pageOf(sorted.map((p) => ({ ...p })), params);
  }
  async findPrice(id: string) {
    const found = this.state.prices.find((p) => p.id === id);
    return found ? { ...found } : null;
  }
  async savePrice(price: PriceList) {
    const i = this.state.prices.findIndex((p) => p.id === price.id);
    const copy = { ...price };
    if (i >= 0) this.state.prices[i] = copy;
    else this.state.prices.push(copy);
  }

  async listPriceTiers(params: PageQueryParams, query?: PriceTierListQuery) {
    const list = query?.skuId ? this.state.priceTiers.filter((t) => t.skuId === query.skuId) : this.state.priceTiers;
    const sorted = [...list].sort((a, b) => a.skuId.localeCompare(b.skuId) || a.minQty - b.minQty);
    return pageOf(sorted.map((t) => ({ ...t })), params);
  }

  async findPriceTier(id: string) {
    const found = this.state.priceTiers.find((t) => t.id === id);
    return found ? { ...found } : null;
  }

  async savePriceTier(tier: PriceTier) {
    const i = this.state.priceTiers.findIndex((t) => t.id === tier.id);
    const copy = { ...tier };
    if (i >= 0) this.state.priceTiers[i] = copy;
    else this.state.priceTiers.push(copy);
  }

  async deletePriceTier(id: string) {
    this.state.priceTiers = this.state.priceTiers.filter((t) => t.id !== id);
  }

  async findBestPriceTier(skuId: string, quantity: number, channelCode: string) {
    const found = this.state.priceTiers
      .filter((t) => t.skuId === skuId && t.channelCode === channelCode && t.enabled && t.minQty <= quantity)
      .sort((a, b) => b.minQty - a.minQty)[0];
    return found ? { ...found } : null;
  }

  async listCategories(params: PageQueryParams) {
    const sorted = [...this.state.categories].sort((a, b) => a.sort - b.sort);
    return pageOf(sorted.map((c) => ({ ...c })), params);
  }

  async findCategory(id: string) {
    const found = this.state.categories.find((c) => c.id === id);
    return found ? { ...found } : null;
  }

  async findCategoryByCode(code: string) {
    const found = this.state.categories.find((c) => c.code === code);
    return found ? { ...found } : null;
  }

  async saveCategory(category: Category) {
    const i = this.state.categories.findIndex((c) => c.id === category.id);
    const copy = { ...category };
    if (i >= 0) this.state.categories[i] = copy;
    else this.state.categories.push(copy);
  }

  async deleteCategory(id: string) {
    this.state.categories = this.state.categories.filter((c) => c.id !== id);
  }

  async listCategoryTree() {
    const nodes = new Map<string, CategoryTreeNode>();
    for (const c of this.state.categories) nodes.set(c.id, { ...c, children: [] });
    const roots: CategoryTreeNode[] = [];
    for (const node of [...nodes.values()].sort((a, b) => a.sort - b.sort)) {
      if (node.parentId && nodes.has(node.parentId)) nodes.get(node.parentId)!.children.push(node);
      else roots.push(node);
    }
    return roots;
  }

  async listWarehouses(params: PageQueryParams) {
    return pageOf(this.state.warehouses.map((w) => ({ ...w })), params);
  }

  async findWarehouse(id: string) {
    const found = this.state.warehouses.find((w) => w.id === id);
    return found ? { ...found } : null;
  }

  async findWarehouseByCode(code: string) {
    const found = this.state.warehouses.find((w) => w.code === code);
    return found ? { ...found } : null;
  }

  async saveWarehouse(warehouse: Warehouse) {
    const i = this.state.warehouses.findIndex((w) => w.id === warehouse.id);
    const copy = { ...warehouse };
    if (i >= 0) this.state.warehouses[i] = copy;
    else this.state.warehouses.push(copy);
  }
  async listLots(params: PageQueryParams) {
    // 列表固定序 (batchCode, location, id) 确定排序分页，与 Prisma 适配器同口径；
    // FEFO 分配序只在占用分配时用（domain/expiry.ts），列表不按效期排。
    const sorted = [...this.state.lots].sort(compareLotOrder);
    return pageOf(sorted.map((l) => ({ ...l })), params);
  }
  async findLot(id: string) {
    const found = this.state.lots.find((l) => l.id === id);
    return found ? { ...found } : null;
  }
  async updateLot(id: string, patch: UpdateLotRequest) {
    const found = this.state.lots.find((l) => l.id === id);
    if (!found) return null;
    if (patch.expiryDate !== undefined) found.expiryDate = patch.expiryDate;
    if (patch.shelfPosition !== undefined) {
      found.shelfPosition = patch.shelfPosition ? { ...patch.shelfPosition } : null;
    }
    return { ...found, shelfPosition: found.shelfPosition ? { ...found.shelfPosition } : null };
  }
  async findLotBySku(skuId: string) {
    // 与 Prisma 适配器同一口径：按批次号、库位、id 固定排序取第一批
    //（不用数组顺序：存量旧单的释放/扣减必须命中同一批次）。
    const found = (await this.listLotsBySku(skuId))[0];
    return found ?? null;
  }

  async listLotsBySku(skuId: string) {
    // 批次固定序 (batchCode, location, id)，比较器在 domain/expiry.ts 与 Prisma 适配器共用口径
    return this.state.lots
      .filter((l) => l.skuId === skuId)
      .sort(compareLotOrder)
      .map((l) => ({ ...l }));
  }

  async listReservations(params: PageQueryParams, query?: StockReservationListQuery) {
    const filtered = this.state.reservations.filter((r) => {
      if (query?.orderId && r.orderId !== query.orderId) return false;
      if (query?.lotId && r.lotId !== query.lotId) return false;
      if (query?.status && r.status !== query.status) return false;
      return true;
    });
    // createdAt 升序、id 次序（码位顺序），与 Prisma 适配器同口径
    const sorted = [...filtered].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1
        : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    return pageOf(sorted.map((r) => ({ ...r })), params);
  }

  async saveReservation(reservation: StockReservation) {
    const i = this.state.reservations.findIndex((r) => r.id === reservation.id);
    const copy = { ...reservation };
    if (i >= 0) this.state.reservations[i] = copy;
    else this.state.reservations.push(copy);
  }

  async findLotByBatchCode(batchCode: string) {
    // 同批次号多仓多批时按批次固定序取第一批，与 Prisma 适配器同口径
    const found = [...this.state.lots].sort(compareLotOrder).find((l) => l.batchCode === batchCode);
    return found ? { ...found } : null;
  }

  async saveLot(lot: InventoryLot) {
    const i = this.state.lots.findIndex((l) => l.id === lot.id);
    // expiryDate / shelfPosition 缺省归一化为 null（无期限 / 未编货位），存量调用方不带时行为不变
    const copy = {
      ...lot,
      expiryDate: lot.expiryDate ?? null,
      shelfPosition: lot.shelfPosition ? { ...lot.shelfPosition } : null,
    };
    if (i >= 0) this.state.lots[i] = copy;
    else this.state.lots.push(copy);
  }

  async saveOrder(order: SalesOrder) {
    const i = this.state.orders.findIndex((o) => o.id === order.id);
    const copy = { ...order };
    if (i >= 0) this.state.orders[i] = copy;
    else this.state.orders.push(copy);
  }

  async listSuppliers(params: PageQueryParams) {
    // search 子串匹配 code / name / contact，不区分大小写，与 Prisma 适配器同口径
    const kw = params.search?.trim().toLowerCase() ?? '';
    const filtered = kw
      ? this.state.suppliers.filter((s) =>
          [s.code, s.name, s.contact ?? ''].some((v) => v.toLowerCase().includes(kw)),
        )
      : this.state.suppliers;
    return pageOf(filtered.map((s) => ({ ...s })), params);
  }

  async findSupplier(id: string) {
    const found = this.state.suppliers.find((s) => s.id === id);
    return found ? { ...found } : null;
  }

  async saveSupplier(supplier: Supplier) {
    const index = this.state.suppliers.findIndex((s) => s.id === supplier.id);
    const copy = { ...supplier };
    if (index >= 0) this.state.suppliers[index] = copy;
    else this.state.suppliers.push(copy);
  }

  async listOrders(params: PageQueryParams) {
    // createdAt 倒序，与 Prisma 适配器同口径（此前内存为插入序、生产为倒序）
    const sorted = [...this.state.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((o) => ({ ...o })), params);
  }
  async findOrder(id: string) {
    const found = this.state.orders.find((o) => o.id === id);
    return found ? { ...found } : null;
  }

  async saveQuotation(quotation: Quotation) {
    const i = this.state.quotations.findIndex((q) => q.id === quotation.id);
    // validUntil 缺省归一为 null，与 Prisma 适配器读回形状一致（null = 不过期）
    const copy = { ...quotation, validUntil: quotation.validUntil ?? null };
    if (i >= 0) this.state.quotations[i] = copy;
    else this.state.quotations.push(copy);
  }

  async listQuotations(params: PageQueryParams) {
    const sorted = [...this.state.quotations].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((q) => ({ ...q })), params);
  }
  async findQuotation(id: string) {
    const found = this.state.quotations.find((q) => q.id === id);
    return found ? { ...found } : null;
  }

  async listPurchaseOrders(params: PageQueryParams) {
    const sorted = [...this.state.purchaseOrders].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((o) => ({ ...o })), params);
  }
  async findPurchaseOrder(id: string) {
    const found = this.state.purchaseOrders.find((o) => o.id === id);
    return found ? { ...found } : null;
  }

  async savePurchaseOrder(order: PurchaseOrder) {
    const i = this.state.purchaseOrders.findIndex((o) => o.id === order.id);
    const copy = { ...order };
    if (i >= 0) this.state.purchaseOrders[i] = copy;
    else this.state.purchaseOrders.push(copy);
  }

  async listReceipts(params: PageQueryParams, query?: GoodsReceiptListQuery) {
    const list = query?.purchaseOrderId
      ? this.state.receipts.filter((r) => r.purchaseOrderId === query.purchaseOrderId)
      : this.state.receipts;
    const sorted = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((r) => ({ ...r, lines: r.lines.map((l) => ({ ...l })) })), params);
  }

  async findReceipt(id: string) {
    const found = this.state.receipts.find((r) => r.id === id);
    return found ? { ...found, lines: found.lines.map((l) => ({ ...l })) } : null;
  }

  async saveReceipt(receipt: GoodsReceipt) {
    const i = this.state.receipts.findIndex((r) => r.id === receipt.id);
    // status 缺省归一为 posted，与 Prisma 列默认值 / 读回形状一致
    const copy = { ...receipt, status: receipt.status ?? 'posted', lines: receipt.lines.map((l) => ({ ...l })) };
    if (i >= 0) this.state.receipts[i] = copy;
    else this.state.receipts.push(copy);
  }

  async listCustomers(params: PageQueryParams) {
    const kw = params.search?.trim().toLowerCase() ?? '';
    const filtered = kw
      ? this.state.customers.filter((c) =>
          [c.code, c.name, c.phone ?? ''].some((v) => v.toLowerCase().includes(kw)),
        )
      : this.state.customers;
    const sorted = [...filtered].sort((a, b) => a.code.localeCompare(b.code));
    return pageOf(sorted.map(copyCustomer), params);
  }

  async findCustomer(id: string) {
    const found = this.state.customers.find((c) => c.id === id);
    return found ? copyCustomer(found) : null;
  }

  async saveCustomer(customer: Customer) {
    const i = this.state.customers.findIndex((c) => c.id === customer.id);
    const copy = copyCustomer(customer);
    if (i >= 0) this.state.customers[i] = copy;
    else this.state.customers.push(copy);
  }

  async listLevelRules() {
    return [...this.state.levelRules]
      .sort((a, b) => a.minSpent.amount - b.minSpent.amount)
      .map((r) => ({ ...r, minSpent: { ...r.minSpent } }));
  }

  async saveLevelRule(rule: LevelRule) {
    const i = this.state.levelRules.findIndex((r) => r.id === rule.id);
    const copy = { ...rule, minSpent: { ...rule.minSpent } };
    if (i >= 0) this.state.levelRules[i] = copy;
    else this.state.levelRules.push(copy);
  }

  async listFollowups(params: PageQueryParams, query?: CustomerFollowupListQuery) {
    const list = query?.customerId
      ? this.state.followups.filter((f) => f.customerId === query.customerId)
      : this.state.followups;
    const sorted = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((f) => ({ ...f })), params);
  }

  async findFollowup(id: string) {
    const found = this.state.followups.find((f) => f.id === id);
    return found ? { ...found } : null;
  }

  async saveFollowup(followup: CustomerFollowup) {
    const i = this.state.followups.findIndex((f) => f.id === followup.id);
    const copy = { ...followup };
    if (i >= 0) this.state.followups[i] = copy;
    else this.state.followups.push(copy);
  }

  async listBalanceTransactions(params: PageQueryParams, query: BalanceTransactionListQuery) {
    const list = this.state.balanceTxs.filter((t) => t.customerId === query.customerId);
    const sorted = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((t) => ({ ...t, amount: { ...t.amount }, balanceAfter: { ...t.balanceAfter } })), params);
  }

  async saveBalanceTransaction(tx: BalanceTransaction) {
    const i = this.state.balanceTxs.findIndex((t) => t.id === tx.id);
    const copy = { ...tx, amount: { ...tx.amount }, balanceAfter: { ...tx.balanceAfter } };
    if (i >= 0) this.state.balanceTxs[i] = copy;
    else this.state.balanceTxs.push(copy);
  }

  async listRmas(params: PageQueryParams) {
    const sorted = [...this.state.rmas].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((r) => ({ ...r })), params);
  }

  async findRma(id: string) {
    const found = this.state.rmas.find((r) => r.id === id);
    return found ? { ...found } : null;
  }

  async saveRma(rma: Rma) {
    const i = this.state.rmas.findIndex((r) => r.id === rma.id);
    const copy = { ...rma };
    if (i >= 0) this.state.rmas[i] = copy;
    else this.state.rmas.push(copy);
  }

  async listApprovalRules() {
    return [...this.state.approvalRules].map(copyApprovalRule);
  }

  async findApprovalRule(id: string) {
    const found = this.state.approvalRules.find((r) => r.id === id);
    return found ? copyApprovalRule(found) : null;
  }

  async saveApprovalRule(rule: ApprovalRule) {
    const i = this.state.approvalRules.findIndex((r) => r.id === rule.id);
    const copy = copyApprovalRule(rule);
    if (i >= 0) this.state.approvalRules[i] = copy;
    else this.state.approvalRules.push(copy);
  }

  async listApprovalInstances(params: PageQueryParams, query?: ApprovalInstanceListQuery) {
    const filtered = this.state.approvalInstances.filter((i) => {
      if (query?.docType && i.docType !== query.docType) return false;
      if (query?.docId && i.docId !== query.docId) return false;
      if (query?.status && i.status !== query.status) return false;
      return true;
    });
    const sorted = [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map(copyApprovalInstance), params);
  }

  async findApprovalInstance(id: string) {
    const found = this.state.approvalInstances.find((i) => i.id === id);
    return found ? copyApprovalInstance(found) : null;
  }

  async findPendingApprovalInstance(docType: ApprovalInstance['docType'], docId: string) {
    const found = this.state.approvalInstances.find(
      (i) => i.docType === docType && i.docId === docId && i.status === 'pending',
    );
    return found ? copyApprovalInstance(found) : null;
  }

  async saveApprovalInstance(instance: ApprovalInstance) {
    const i = this.state.approvalInstances.findIndex((x) => x.id === instance.id);
    const copy = copyApprovalInstance(instance);
    if (i >= 0) this.state.approvalInstances[i] = copy;
    else this.state.approvalInstances.push(copy);
  }

  async listApprovalRecords(params: PageQueryParams, query?: ApprovalRecordListQuery) {
    const filtered = this.state.approvalRecords.filter((r) => {
      if (query?.instanceId && r.instanceId !== query.instanceId) return false;
      if (query?.docType && r.docType !== query.docType) return false;
      if (query?.docId && r.docId !== query.docId) return false;
      return true;
    });
    const sorted = [...filtered].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.level - b.level,
    );
    return pageOf(sorted.map(copyApprovalRecord), params);
  }

  async saveApprovalRecord(record: ApprovalRecord) {
    const i = this.state.approvalRecords.findIndex((r) => r.id === record.id);
    const copy = copyApprovalRecord(record);
    if (i >= 0) this.state.approvalRecords[i] = copy;
    else this.state.approvalRecords.push(copy);
  }

  async listRolePermissions(role: Role) {
    return this.state.rolePermissions.filter((r) => r.role === role).map((r) => ({ ...r }));
  }

  async saveRolePermissions(role: Role, rows: RolePermission[]) {
    this.state.rolePermissions = [
      ...this.state.rolePermissions.filter((r) => r.role !== role),
      ...rows.map((r) => ({ ...r })),
    ];
  }

  async listExchanges(params: PageQueryParams) {
    const sorted = [...this.state.exchanges].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((e) => ({ ...e, diffAmount: e.diffAmount ? { ...e.diffAmount } : null })), params);
  }

  async findExchange(id: string) {
    const found = this.state.exchanges.find((e) => e.id === id);
    return found ? { ...found, diffAmount: found.diffAmount ? { ...found.diffAmount } : null } : null;
  }

  async saveExchange(exchange: Exchange) {
    const i = this.state.exchanges.findIndex((e) => e.id === exchange.id);
    const copy = { ...exchange, diffAmount: exchange.diffAmount ? { ...exchange.diffAmount } : null };
    if (i >= 0) this.state.exchanges[i] = copy;
    else this.state.exchanges.push(copy);
  }

  async listShipments(params: PageQueryParams) {
    const sorted = [...this.state.shipments].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((s) => ({ ...s, lines: s.lines.map((l) => ({ ...l })) })), params);
  }

  async findShipment(id: string) {
    const found = this.state.shipments.find((s) => s.id === id);
    return found ? { ...found, lines: found.lines.map((l) => ({ ...l })) } : null;
  }

  async saveShipment(shipment: Shipment) {
    const i = this.state.shipments.findIndex((s) => s.id === shipment.id);
    const copy = { ...shipment, lines: shipment.lines.map((l) => ({ ...l })) };
    if (i >= 0) this.state.shipments[i] = copy;
    else this.state.shipments.push(copy);
  }

  async listInvoices(params: PageQueryParams) {
    const sorted = [...this.state.invoices].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((v) => ({ ...v })), params);
  }

  async findInvoice(id: string) {
    const found = this.state.invoices.find((v) => v.id === id);
    return found ? { ...found } : null;
  }

  async saveInvoice(invoice: Invoice) {
    const i = this.state.invoices.findIndex((v) => v.id === invoice.id);
    const copy = { ...invoice };
    if (i >= 0) this.state.invoices[i] = copy;
    else this.state.invoices.push(copy);
  }

  async listReceiptVouchers(params: PageQueryParams) {
    const sorted = [...this.state.receiptVouchers].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((v) => ({ ...v })), params);
  }

  async findReceiptVoucher(id: string) {
    const found = this.state.receiptVouchers.find((v) => v.id === id);
    return found ? { ...found } : null;
  }

  async saveReceiptVoucher(voucher: ReceiptVoucher) {
    const i = this.state.receiptVouchers.findIndex((v) => v.id === voucher.id);
    const copy = { ...voucher };
    if (i >= 0) this.state.receiptVouchers[i] = copy;
    else this.state.receiptVouchers.push(copy);
  }

  async listPaymentVouchers(params: PageQueryParams) {
    const sorted = [...this.state.paymentVouchers].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((v) => ({ ...v })), params);
  }

  async findPaymentVoucher(id: string) {
    const found = this.state.paymentVouchers.find((v) => v.id === id);
    return found ? { ...found } : null;
  }

  async savePaymentVoucher(voucher: PaymentVoucher) {
    const i = this.state.paymentVouchers.findIndex((v) => v.id === voucher.id);
    const copy = { ...voucher };
    if (i >= 0) this.state.paymentVouchers[i] = copy;
    else this.state.paymentVouchers.push(copy);
  }

  async listAllocations(params: PageQueryParams, query?: AllocationListQuery) {
    const filtered = this.state.allocations.filter((a) => {
      if (query?.docId && a.docId !== query.docId) return false;
      if (query?.docType && a.docType !== query.docType) return false;
      if (query?.orderId && a.orderId !== query.orderId) return false;
      return true;
    });
    const sorted = [...filtered].sort((a, b) =>
      query?.order === 'asc'
        ? a.createdAt.localeCompare(b.createdAt)
        : b.createdAt.localeCompare(a.createdAt),
    );
    return pageOf(sorted.map((a) => ({ ...a })), params);
  }

  async saveAllocation(allocation: Allocation) {
    const i = this.state.allocations.findIndex((a) => a.id === allocation.id);
    const copy = { ...allocation };
    if (i >= 0) this.state.allocations[i] = copy;
    else this.state.allocations.push(copy);
  }

  async deleteAllocation(id: string) {
    this.state.allocations = this.state.allocations.filter((a) => a.id !== id);
  }

  async listTransfers(params: PageQueryParams) {
    const sorted = [...this.state.transfers].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((t) => ({ ...t })), params);
  }

  async findTransfer(id: string) {
    const found = this.state.transfers.find((t) => t.id === id);
    return found ? { ...found } : null;
  }

  async saveTransfer(transfer: Transfer) {
    const i = this.state.transfers.findIndex((t) => t.id === transfer.id);
    const copy = { ...transfer };
    if (i >= 0) this.state.transfers[i] = copy;
    else this.state.transfers.push(copy);
  }

  async listStocktakes(params: PageQueryParams) {
    const sorted = [...this.state.stocktakes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((s) => ({ ...s })), params);
  }

  async findStocktake(id: string) {
    const found = this.state.stocktakes.find((s) => s.id === id);
    return found ? { ...found } : null;
  }

  async saveStocktake(stocktake: Stocktake) {
    const i = this.state.stocktakes.findIndex((s) => s.id === stocktake.id);
    const copy = { ...stocktake };
    if (i >= 0) this.state.stocktakes[i] = copy;
    else this.state.stocktakes.push(copy);
  }

  /** 审计列表：createdAt 倒序；entity 精确过滤、action 子串过滤，与 Prisma 适配器同口径 */
  async listAuditEvents(params: AuditEventListQuery) {
    const filtered = this.state.auditEvents.filter((e) => {
      if (params.entity && e.targetType !== params.entity) return false;
      if (params.action && !e.action.includes(params.action)) return false;
      return true;
    });
    const sorted = [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return pageOf(sorted.map((e) => ({ ...e, payload: e.payload ? { ...e.payload } : null })), params);
  }

  async findAuditEvent(id: string) {
    const found = this.state.auditEvents.find((e) => e.id === id);
    return found ? { ...found, payload: found.payload ? { ...found.payload } : null } : null;
  }

  async saveAuditEvent(event: AuditEvent) {
    const i = this.state.auditEvents.findIndex((e) => e.id === event.id);
    const copy = { ...event, payload: event.payload ? { ...event.payload } : null };
    if (i >= 0) this.state.auditEvents[i] = copy;
    else this.state.auditEvents.push(copy);
  }

  /** 会计凭证列表：status / sourceType / sourceId / sourceEvent 精确过滤，search 子串匹配凭证号 / 摘要 / 来源单号；createdAt 倒序、id 次序 */
  async listVouchers(params: PageQueryParams, query?: VoucherListQuery) {
    const kw = params.search?.trim().toLowerCase() ?? '';
    const filtered = this.state.vouchers.filter((v) => {
      if (query?.status && v.status !== query.status) return false;
      if (query?.sourceType && v.sourceType !== query.sourceType) return false;
      if (query?.sourceId && v.sourceId !== query.sourceId) return false;
      if (query?.sourceEvent && v.sourceEvent !== query.sourceEvent) return false;
      if (kw && ![v.voucherNo, v.summary, v.sourceNo ?? ''].some((x) => x.toLowerCase().includes(kw))) return false;
      return true;
    });
    const sorted = [...filtered].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
    );
    return pageOf(sorted.map(copyVoucher), params);
  }

  async findVoucher(id: string) {
    const found = this.state.vouchers.find((v) => v.id === id);
    return found ? copyVoucher(found) : null;
  }

  async saveVoucher(voucher: AccountingVoucher) {
    const i = this.state.vouchers.findIndex((v) => v.id === voucher.id);
    const copy = copyVoucher(voucher);
    if (i >= 0) this.state.vouchers[i] = copy;
    else this.state.vouchers.push(copy);
  }

  /** 失败时回滚到事务前快照，保证「占库存 + 建订单」原子性 */
  async runInTransaction<T>(fn: (tx: DatabasePort) => Promise<T>): Promise<T> {
    const snapshot = structuredClone(this.state);
    try {
      return await fn(this);
    } catch (error) {
      this.state = snapshot;
      throw error;
    }
  }
}
