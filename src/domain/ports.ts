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
import { ERROR_CODE_HTTP_STATUS, type ErrorCode } from '@erp/contracts';

/** 核销记录列表过滤：按单据（docId + docType）或按被核销订单查；order 缺省倒序 */
export type AllocationListQuery = {
  docId?: string;
  docType?: Allocation['docType'];
  orderId?: string;
  /** 按 createdAt 排序：'desc'（缺省，既有习惯）/ 'asc'（嵌套核销明细用，先核销的在前） */
  order?: 'asc' | 'desc';
};

/** 审批实例列表过滤：mine（待我审批）不在仓储层过滤，由 ApprovalService 按当前级审批人判定 */
export type ApprovalInstanceListQuery = {
  docType?: ApprovalInstance['docType'];
  docId?: string;
  status?: ApprovalInstance['status'];
};

/** 审批记录列表过滤：按实例（详情时间线）或按单据查 */
export type ApprovalRecordListQuery = {
  instanceId?: string;
  docType?: ApprovalRecord['docType'];
  docId?: string;
};

/** 占用明细列表过滤：按订单（订单详情）/ 按批次（批次详情）/ 按状态查；createdAt 升序、id 次序 */
export type StockReservationListQuery = {
  orderId?: string;
  lotId?: string;
  status?: StockReservation['status'];
};

/**
 * 会计凭证列表过滤：status / sourceType 供列表页，sourceId / sourceEvent 供
 * 自动凭证幂等键 (sourceType, sourceId, sourceEvent) 精确查找与按来源红冲；
 * search 子串匹配 voucherNo / summary / sourceNo（走 PageQueryParams.search）。
 */
export type VoucherListQuery = {
  status?: AccountingVoucher['status'];
  sourceType?: AccountingVoucher['sourceType'];
  sourceId?: string;
  sourceEvent?: string;
};

/** 错误码唯一真源在 @erp/contracts（ErrorCodeSchema），api 不再手写一份枚举 */
export type DomainErrorCode = ErrorCode;

/**
 * 纯领域异常，不依赖任何 Web 框架；由 interface 层统一转换为 HTTP 响应。
 * status 缺省取契约的 ERROR_CODE_HTTP_STATUS；显式传 status 只用于语义
 * 例外（如 INVALID_STATE 表示状态冲突时 409），FORBIDDEN 恒 403 不许覆盖。
 */
export class DomainError extends Error {
  readonly status: number;

  constructor(
    readonly code: DomainErrorCode,
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = 'DomainError';
    this.status = status ?? ERROR_CODE_HTTP_STATUS[code];
  }
}

/** 分页结果：与 HTTP 响应形状一致 { items, total, page, pageSize } */
export type Page<T> = {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
};

export abstract class DatabasePort {
  abstract findPrincipalByUsername(username: string): Promise<Principal | null>;
  /** 仅供认证校验，不通过契约对外暴露 */
  abstract findPasswordHash(username: string): Promise<string | null>;
  abstract findPrincipal(id: string): Promise<Principal | null>;
  /** 新建/改用户时一并写口令 hash；改用户不改密码时调用方传现存 hash */
  abstract savePrincipal(principal: Principal, passwordHash: string): Promise<void>;
  abstract listPrincipals(params: PageQueryParams): Promise<Page<Principal>>;
  abstract listSpus(params: PageQueryParams): Promise<Page<Spu>>;
  abstract findSpu(id: string): Promise<Spu | null>;
  abstract saveSpu(spu: Spu): Promise<void>;
  abstract listSkus(params: PageQueryParams): Promise<Page<Sku>>;
  abstract findSku(id: string): Promise<Sku | null>;
  abstract saveSku(sku: Sku): Promise<void>;
  abstract findPriceBySku(skuId: string): Promise<PriceList | null>;
  abstract listPrices(params: PageQueryParams): Promise<Page<PriceList>>;
  abstract findPrice(id: string): Promise<PriceList | null>;
  abstract savePrice(price: PriceList): Promise<void>;
  abstract listPriceTiers(params: PageQueryParams, query?: PriceTierListQuery): Promise<Page<PriceTier>>;
  abstract findPriceTier(id: string): Promise<PriceTier | null>;
  abstract savePriceTier(tier: PriceTier): Promise<void>;
  abstract deletePriceTier(id: string): Promise<void>;
  /** 阶梯取价：满足 minQty ≤ 数量的已启用档中 minQty 最大的一条，无档返回 null */
  abstract findBestPriceTier(skuId: string, quantity: number, channelCode: string): Promise<PriceTier | null>;
  abstract listCategories(params: PageQueryParams): Promise<Page<Category>>;
  abstract findCategory(id: string): Promise<Category | null>;
  abstract findCategoryByCode(code: string): Promise<Category | null>;
  abstract saveCategory(category: Category): Promise<void>;
  abstract deleteCategory(id: string): Promise<void>;
  abstract listCategoryTree(): Promise<CategoryTreeNode[]>;
  abstract listWarehouses(params: PageQueryParams): Promise<Page<Warehouse>>;
  abstract findWarehouse(id: string): Promise<Warehouse | null>;
  abstract findWarehouseByCode(code: string): Promise<Warehouse | null>;
  abstract saveWarehouse(warehouse: Warehouse): Promise<void>;
  /** 批次列表：固定序 (batchCode, location, id) 分页；与 FEFO 分配序分离，列表不按效期排 */
  abstract listLots(params: PageQueryParams): Promise<Page<InventoryLot>>;
  abstract findLot(id: string): Promise<InventoryLot | null>;
  /**
   * 补录/修正批次到期日与货位（PATCH /inventory/lots/:id）：
   * patch 里带的字段才改（expiryDate null = 清除为无期限，shelfPosition null = 清除货位）；
   * 批次不存在返回 null。
   */
  abstract updateLot(id: string, patch: UpdateLotRequest): Promise<InventoryLot | null>;
  /**
   * 同一 SKU 有多个批次时按批次号、库位、id 固定排序取第一批。
   * 存量旧单（无占用明细）的取消释放 / 履约扣减、以及采购/RMA/换货入库仍走这里。
   */
  abstract findLotBySku(skuId: string): Promise<InventoryLot | null>;
  /**
   * 该 SKU 全部批次，排序与 findLotBySku 同序（batchCode, location, id 升序）；
   * 建单逐批占用走这里，占用前由 domain/expiry.ts 的 allocatableLots 重排 FEFO 序并跳过期批。
   */
  abstract listLotsBySku(skuId: string): Promise<InventoryLot[]>;
  abstract saveLot(lot: InventoryLot): Promise<void>;
  /** 占用明细：createdAt 升序、id 次序（确定排序，占用顺序可复原） */
  abstract listReservations(params: PageQueryParams, query?: StockReservationListQuery): Promise<Page<StockReservation>>;
  abstract saveReservation(reservation: StockReservation): Promise<void>;
  abstract saveOrder(order: SalesOrder): Promise<void>;
  abstract listOrders(params: PageQueryParams): Promise<Page<SalesOrder>>;
  abstract findOrder(id: string): Promise<SalesOrder | null>;
  /** 报价单：报价不占库存、不产生应收；转单时复用销售订单建单逻辑 */
  abstract saveQuotation(quotation: Quotation): Promise<void>;
  abstract listQuotations(params: PageQueryParams): Promise<Page<Quotation>>;
  abstract findQuotation(id: string): Promise<Quotation | null>;
  abstract listSuppliers(params: PageQueryParams): Promise<Page<Supplier>>;
  abstract findSupplier(id: string): Promise<Supplier | null>;
  abstract saveSupplier(supplier: Supplier): Promise<void>;
  abstract listPurchaseOrders(params: PageQueryParams): Promise<Page<PurchaseOrder>>;
  abstract findPurchaseOrder(id: string): Promise<PurchaseOrder | null>;
  abstract savePurchaseOrder(order: PurchaseOrder): Promise<void>;
  abstract listReceipts(params: PageQueryParams, query?: GoodsReceiptListQuery): Promise<Page<GoodsReceipt>>;
  abstract findReceipt(id: string): Promise<GoodsReceipt | null>;
  abstract saveReceipt(receipt: GoodsReceipt): Promise<void>;
  abstract listCustomers(params: PageQueryParams): Promise<Page<Customer>>;
  abstract findCustomer(id: string): Promise<Customer | null>;
  abstract saveCustomer(customer: Customer): Promise<void>;
  /** 等级规则：全量小表，不分页 */
  abstract listLevelRules(): Promise<LevelRule[]>;
  abstract saveLevelRule(rule: LevelRule): Promise<void>;
  /** 跟进记录：customerId 为空 = 全客户 */
  abstract listFollowups(params: PageQueryParams, query?: CustomerFollowupListQuery): Promise<Page<CustomerFollowup>>;
  abstract findFollowup(id: string): Promise<CustomerFollowup | null>;
  abstract saveFollowup(followup: CustomerFollowup): Promise<void>;
  /** 余额流水：始终按客户查 */
  abstract listBalanceTransactions(params: PageQueryParams, query: BalanceTransactionListQuery): Promise<Page<BalanceTransaction>>;
  abstract saveBalanceTransaction(tx: BalanceTransaction): Promise<void>;
  abstract listRmas(params: PageQueryParams): Promise<Page<Rma>>;
  abstract findRma(id: string): Promise<Rma | null>;
  abstract saveRma(rma: Rma): Promise<void>;
  abstract listShipments(params: PageQueryParams): Promise<Page<Shipment>>;
  abstract findShipment(id: string): Promise<Shipment | null>;
  abstract saveShipment(shipment: Shipment): Promise<void>;
  abstract listInvoices(params: PageQueryParams): Promise<Page<Invoice>>;
  abstract findInvoice(id: string): Promise<Invoice | null>;
  abstract saveInvoice(invoice: Invoice): Promise<void>;
  /** 收款单：一张单可多次核销；读路径由 service 汇总核销记录填充派生字段 */
  abstract listReceiptVouchers(params: PageQueryParams): Promise<Page<ReceiptVoucher>>;
  abstract findReceiptVoucher(id: string): Promise<ReceiptVoucher | null>;
  abstract saveReceiptVoucher(voucher: ReceiptVoucher): Promise<void>;
  /** 付款单：与收款单镜像（无余额方式） */
  abstract listPaymentVouchers(params: PageQueryParams): Promise<Page<PaymentVoucher>>;
  abstract findPaymentVoucher(id: string): Promise<PaymentVoucher | null>;
  abstract savePaymentVoucher(voucher: PaymentVoucher): Promise<void>;
  /** 核销记录：一条记录 = 一次核销动作；按 docId 查某单的核销，按 orderId 查某单的已核销 */
  abstract listAllocations(params: PageQueryParams, query?: AllocationListQuery): Promise<Page<Allocation>>;
  abstract saveAllocation(allocation: Allocation): Promise<void>;
  abstract deleteAllocation(id: string): Promise<void>;
  abstract listTransfers(params: PageQueryParams): Promise<Page<Transfer>>;
  abstract findTransfer(id: string): Promise<Transfer | null>;
  abstract saveTransfer(transfer: Transfer): Promise<void>;
  abstract listStocktakes(params: PageQueryParams): Promise<Page<Stocktake>>;
  abstract findStocktake(id: string): Promise<Stocktake | null>;
  abstract saveStocktake(stocktake: Stocktake): Promise<void>;
  /** 审批规则：每种单据一条（采购单 / 销售订单 / 付款单），levels 为多级审批人 */
  abstract listApprovalRules(): Promise<ApprovalRule[]>;
  abstract findApprovalRule(id: string): Promise<ApprovalRule | null>;
  abstract saveApprovalRule(rule: ApprovalRule): Promise<void>;
  /** 审批实例：单据命中规则时生成，levels 为生成时快照；列表按 createdAt 倒序 */
  abstract listApprovalInstances(params: PageQueryParams, query?: ApprovalInstanceListQuery): Promise<Page<ApprovalInstance>>;
  abstract findApprovalInstance(id: string): Promise<ApprovalInstance | null>;
  /** 某单据当前在途（pending）的审批实例，无则 null；同一单据同时至多一个 */
  abstract findPendingApprovalInstance(docType: ApprovalInstance['docType'], docId: string): Promise<ApprovalInstance | null>;
  abstract saveApprovalInstance(instance: ApprovalInstance): Promise<void>;
  /** 审批记录：只增不改；按 createdAt / level 升序（时间线，先审的在前） */
  abstract listApprovalRecords(params: PageQueryParams, query?: ApprovalRecordListQuery): Promise<Page<ApprovalRecord>>;
  abstract saveApprovalRecord(record: ApprovalRecord): Promise<void>;
  /** 角色权限：某角色一行都没有 = 走代码默认；save 全量替换该角色的所有行 */
  abstract listRolePermissions(role: Role): Promise<RolePermission[]>;
  abstract saveRolePermissions(role: Role, rows: RolePermission[]): Promise<void>;
  /** 换货单 */
  abstract listExchanges(params: PageQueryParams): Promise<Page<Exchange>>;
  abstract findExchange(id: string): Promise<Exchange | null>;
  abstract saveExchange(exchange: Exchange): Promise<void>;
  /** 盘点批量导入：按批次号查批次 */
  abstract findLotByBatchCode(batchCode: string): Promise<InventoryLot | null>;
  /** 审计日志：拦截器横切写入；列表按 createdAt 倒序，entity 精确过滤、action 子串过滤 */
  abstract listAuditEvents(params: AuditEventListQuery): Promise<Page<AuditEvent>>;
  abstract findAuditEvent(id: string): Promise<AuditEvent | null>;
  abstract saveAuditEvent(event: AuditEvent): Promise<void>;
  /** 订单确认与库存占用必须在同一事务边界；回调收到事务内的仓储句柄 */
  /** 会计凭证：列表 createdAt 倒序、id 次序（确定排序）；分录行随凭证一并读写 */
  abstract listVouchers(params: PageQueryParams, query?: VoucherListQuery): Promise<Page<AccountingVoucher>>;
  abstract findVoucher(id: string): Promise<AccountingVoucher | null>;
  abstract saveVoucher(voucher: AccountingVoucher): Promise<void>;
  abstract runInTransaction<T>(fn: (tx: DatabasePort) => Promise<T>): Promise<T>;
}
