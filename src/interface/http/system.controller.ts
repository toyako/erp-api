import { Body, Controller, Get, Headers, Param, Patch, Post, Put, Query, UseInterceptors } from '@nestjs/common';
import { DomainError } from '../../domain/ports';
import { Public, RequirePermission } from './auth.guard';
import { ZodValidationPipe } from './zod-validation.pipe';
import {
  type AuditEventListQuery,
  AuditEventListQuerySchema,
  type CreateApprovalRuleRequest,
  CreateApprovalRuleRequestSchema,
  type CreatePrincipalRequest,
  CreatePrincipalRequestSchema,
  type LoginRequest,
  LoginRequestSchema,
  type PageQueryParams,
  PageQueryParamsSchema,
  RoleSchema,
  type UpdateApprovalRuleRequest,
  UpdateApprovalRuleRequestSchema,
  type UpdatePrincipalRequest,
  UpdatePrincipalRequestSchema,
  type UpdateRolePermissionsRequest,
  UpdateRolePermissionsRequestSchema,
} from '@erp/contracts';
import { IamService } from '../../application/iam.service';
import { PermissionService } from '../../application/permission.service';
import { ApprovalRuleService } from '../../application/approval-rule.service';
import { AuditService } from '../../application/audit.service';
import { AuditInterceptor } from './audit.interceptor';

/** 系统管理：登录 / 用户 / 角色权限 / 审批规则配置 / 操作审计。路由与行为与拆分前的单体 ErpController 逐字一致（2026-12-13 架构整改）。 */
@Controller()
@UseInterceptors(AuditInterceptor)
export class SystemController {
  constructor(
    private readonly iam: IamService,
    private readonly permissions: PermissionService,
    private readonly approvalRule: ApprovalRuleService,
    private readonly audit: AuditService,
  ) {}

  @Public()
  @Post('auth/login')
  login(@Body(new ZodValidationPipe(LoginRequestSchema)) body: LoginRequest) {
    return this.iam.login(body);
  }

  @Get('users/me')
  me(@Headers('authorization') authorization?: string) {
    return this.iam.currentUser(authorization);
  }

  @RequirePermission('system.users:view')
  @Get('iam/principals')
  async principals(
    @Query(new ZodValidationPipe(PageQueryParamsSchema)) query: PageQueryParams,
  ) {
    return this.iam.listPrincipals(query);
  }

  @RequirePermission('system.users:edit')
  @Post('iam/principals')
  createPrincipal(
    @Body(new ZodValidationPipe(CreatePrincipalRequestSchema)) body: CreatePrincipalRequest,
  ) {
    return this.iam.createPrincipal(body);
  }

  /** 改用户：姓名 / 角色 / 密码按需改，用户名不可改 */
  @RequirePermission('system.users:edit')
  @Patch('iam/principals/:id')
  updatePrincipal(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePrincipalRequestSchema)) body: UpdatePrincipalRequest,
  ) {
    return this.iam.updatePrincipal(id, body);
  }

  /** 角色权限：仅 admin 可看；无库记录时返回代码默认并标 isDefault */
  @RequirePermission('system.permissions:view')
  @Get('iam/roles/:role/permissions')
  rolePermissions(@Param('role') role: string) {
    return this.permissions.getRolePermissions(this.parseRole(role));
  }

  /** 当前登录账号的生效权限：供前端菜单/按钮用；任意登录账号可调 */
  @RequirePermission()
  @Get('iam/me/permissions')
  async myPermissions(@Headers('authorization') authorization?: string) {
    const principal = await this.iam.currentUser(authorization);
    return { permissions: await this.permissions.getMyPermissions(principal.roles) };
  }

  /** 改角色权限：全量替换；admin 不可改（恒为全部） */
  @RequirePermission('system.permissions:edit')
  @Put('iam/roles/:role/permissions')
  updateRolePermissions(
    @Param('role') role: string,
    @Body(new ZodValidationPipe(UpdateRolePermissionsRequestSchema)) body: UpdateRolePermissionsRequest,
  ) {
    return this.permissions.saveRolePermissions(this.parseRole(role), body.permissions);
  }

  private parseRole(role: string) {
    const parsed = RoleSchema.safeParse(role);
    if (!parsed.success) throw new DomainError('INVALID_STATE', `无效的角色 ${role}`, 400);
    return parsed.data;
  }

  /** 审批流配置（第 8 批）：v1 只有采购单门槛一条规则 */
  @RequirePermission('system.approval-rules:view')
  @Get('approval-rules')
  async approvalRules() {
    return this.approvalRule.listApprovalRules();
  }

  @RequirePermission('system.approval-rules:edit')
  @Patch('approval-rules/:id')
  updateApprovalRule(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateApprovalRuleRequestSchema)) body: UpdateApprovalRuleRequest,
  ) {
    return this.approvalRule.updateApprovalRule(id, body);
  }

  @RequirePermission('system.approval-rules:edit')
  @Post('approval-rules')
  createApprovalRule(
    @Body(new ZodValidationPipe(CreateApprovalRuleRequestSchema)) body: CreateApprovalRuleRequest,
  ) {
    return this.approvalRule.createApprovalRule(body);
  }

  /** 操作审计日志列表：entity 精确过滤、action 子串过滤；只读，不记审计 */
  @RequirePermission('system.audit:view')
  @Get('audit/events')
  async auditEvents(
    @Query(new ZodValidationPipe(AuditEventListQuerySchema)) query: AuditEventListQuery,
  ) {
    return this.audit.listEvents(query);
  }
}
