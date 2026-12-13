import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { PrismaClient } from '@prisma/client';
import { IamService } from './application/iam.service';
import { PermissionService } from './application/permission.service';
import { ApprovalRuleService } from './application/approval-rule.service';
import { AccountingService } from './application/accounting.service';
import { ApprovalService } from './application/approval.service';
import { ExchangeService } from './application/exchange.service';
import { ImportService } from './application/import.service';
import { CategoryService } from './application/category.service';
import { CreditService } from './application/credit.service';
import { CustomerService } from './application/customer.service';
import { DashboardService } from './application/dashboard.service';
import { InventoryService } from './application/inventory.service';
import { InvoiceService } from './application/invoice.service';
import { PaymentVoucherService } from './application/payment-voucher.service';
import { PriceTierService } from './application/price-tier.service';
import { ProductService } from './application/product.service';
import { PurchaseService } from './application/purchase.service';
import { ReceiptVoucherService } from './application/receipt-voucher.service';
import { RmaService } from './application/rma.service';
import { QuotationService } from './application/quotation.service';
import { SalesService } from './application/sales.service';
import { ShipmentService } from './application/shipment.service';
import { StocktakeService } from './application/stocktake.service';
import { TransferService } from './application/transfer.service';
import { WarehouseService } from './application/warehouse.service';
import { SupplierService } from './application/supplier.service';
import { AuditService } from './application/audit.service';
import { DatabasePort } from './domain/ports';
import { InMemoryDatabase } from './infrastructure/in-memory.database';
import { PrismaDatabase } from './infrastructure/prisma.database';
import { ApprovalController } from './interface/http/approval.controller';
import { FinanceController } from './interface/http/finance.controller';
import { ImportController } from './interface/http/import.controller';
import { InventoryController } from './interface/http/inventory.controller';
import { ProductController } from './interface/http/product.controller';
import { PurchaseController } from './interface/http/purchase.controller';
import { SalesController } from './interface/http/sales.controller';
import { SystemController } from './interface/http/system.controller';
import { WorkbenchController } from './interface/http/workbench.controller';
import { AuditInterceptor } from './interface/http/audit.interceptor';
import { AuthGuard } from './interface/http/auth.guard';

/** ERP_DB_ADAPTER=prisma 时连真实数据库，否则用内存演示适配器 */
function createDatabase(): DatabasePort {
  if (process.env.ERP_DB_ADAPTER === 'prisma') {
    return new PrismaDatabase(new PrismaClient());
  }
  return new InMemoryDatabase();
}

@Module({
  controllers: [
    WorkbenchController,
    SystemController,
    ApprovalController,
    SalesController,
    PurchaseController,
    ProductController,
    InventoryController,
    FinanceController,
    ImportController,
  ],
  providers: [
    IamService,
    PermissionService,
    SalesService,
    QuotationService,
    PurchaseService,
    ProductService,
    CategoryService,
    PriceTierService,
    WarehouseService,
    CustomerService,
    RmaService,
    ShipmentService,
    InvoiceService,
    ReceiptVoucherService,
    PaymentVoucherService,
    TransferService,
    StocktakeService,
    ApprovalRuleService,
    ApprovalService,
    ExchangeService,
    ImportService,
    DashboardService,
    CreditService,
    AccountingService,
    InventoryService,
    SupplierService,
    AuditService,
    AuditInterceptor,
    AuthGuard,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: DatabasePort, useFactory: createDatabase },
  ],
})
export class AppModule {}
