import { Body, Controller, Get, Param, Patch, Query, Req, UseInterceptors } from '@nestjs/common';
import { RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type ApprovalListQuery,
  ApprovalListQuerySchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  type UpdateApprovalRequest,
  UpdateApprovalRequestSchema,
} from '@erp/contracts';
import { ApprovalService } from '../../application/approval.service';
import { actorOf } from './actor';
import { AuditInterceptor } from './audit.interceptor';

/** 待我审批：审批实例列表 / 详情 / 记录时间线 / 通过驳回。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class ApprovalController {
  constructor(
    private readonly approvals: ApprovalService,
  ) {}

  /**
   * 待我审批（审批实例）：列表 / 详情 / 记录时间线 / PATCH 通过或驳回（RESTful，零动作端点）。
   * mine=true 只看当前登录账号能审的当前级。
   */
  @RequirePermission('workbench.approvals:view')
  @Get('approvals')
  async listApprovals(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
    @Query(new ZodValidationPipe(ApprovalListQuerySchema)) filter: ApprovalListQuery,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.approvals.listForActor(actorOf(req), filter, query);
  }

  @RequirePermission('workbench.approvals:view')
  @Get('approvals/:id')
  async getApproval(@Param('id') id: string) {
    return this.approvals.getInstance(id);
  }

  @RequirePermission('workbench.approvals:view')
  @Get('approvals/:id/records')
  async listApprovalRecords(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.approvals.listRecords(id, query);
  }

  @RequirePermission('workbench.approvals:edit')
  @Patch('approvals/:id')
  updateApproval(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateApprovalRequestSchema)) body: UpdateApprovalRequest,
    @Req() req?: { user?: { username?: string; roles?: string[] } },
  ) {
    return this.approvals.updateApproval(id, actorOf(req), body);
  }
}
