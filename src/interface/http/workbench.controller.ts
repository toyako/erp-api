import { Controller, Get, Query, UseInterceptors } from '@nestjs/common';
import { Public, RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type MovementListQuery,
  MovementListQuerySchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type ReportQuery,
  ReportQuerySchema,
  type TodoListQuery,
  TodoListQuerySchema,
} from '@erp/contracts';
import { DashboardService } from '../../application/dashboard.service';
import { AuditInterceptor } from './audit.interceptor';

/** 工作台与经营概览：健康检查 / 仪表盘聚合 / 待办 / 库存流水。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class WorkbenchController {
  constructor(
    private readonly dashboard: DashboardService,
  ) {}

  @Public()
  @Get('health')
  health() {
    return { status: 'ok', service: 'erp-api', mode: process.env.DESKTOP_MODE ?? 'demo' };
  }

  /** 仪表盘汇总：聚合页不再拉全量列表 */
  @RequirePermission('workbench.overview:view')
  @Get('dashboard/overview')
  overview() {
    return this.dashboard.getOverview();
  }

  @RequirePermission('report.analysis:view')
  @Get('dashboard/report')
  report(
    @Query(new ZodValidationPipe(ReportQuerySchema)) query: ReportQuery,
  ) {
    return this.dashboard.getReport(query.range);
  }

  @RequirePermission('report.analysis:view')
  @Get('dashboard/purchase-report')
  purchaseReport(
    @Query(new ZodValidationPipe(ReportQuerySchema)) query: ReportQuery,
  ) {
    return this.dashboard.getPurchaseReport(query.range);
  }

  @RequirePermission('workbench.todo:view')
  @Get('dashboard/todos')
  todos(
    @Query(new ZodValidationPipe(TodoListQuerySchema)) query: TodoListQuery,
  ) {
    return this.dashboard.listTodos(query);
  }

  @RequirePermission('finance.receivables:view')
  @Get('dashboard/finance-summary')
  financeSummary() {
    return this.dashboard.getFinanceSummary();
  }

  @RequirePermission('finance.receivables:view')
  @Get('dashboard/receivables')
  receivables(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.dashboard.listReceivables(query);
  }

  @RequirePermission('finance.receivables:view')
  @Get('dashboard/payables')
  payables(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.dashboard.listPayables(query);
  }

  @RequirePermission('system.users:view', 'system.approval-rules:view', 'system.permissions:view')
  @Get('dashboard/recent-activity')
  recentActivity() {
    return this.dashboard.getRecentActivity();
  }

  @RequirePermission('stock.flow:view')
  @Get('dashboard/movements')
  movements(
    @Query(new ZodValidationPipe(MovementListQuerySchema)) query: MovementListQuery,
  ) {
    return this.dashboard.listMovements(query);
  }
}
