import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { PermissionKey } from '@erp/contracts';
import { DomainError } from '../../domain/ports';
import { IamService } from '../../application/iam.service';
import { PermissionService } from '../../application/permission.service';

export const PUBLIC_KEY = 'erp:public';
export const PERMISSION_KEY = 'erp:permission';

/** 不走守卫的公开接口（登录、健康检查、公开产品读取） */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/**
 * 声明接口所需权限（任一满足即放行）。
 * 空数组 = 任意登录账号可调（自查类接口，如 GET /iam/me/permissions）。
 * admin 恒为全部权限，直接放行。
 * 未标注的接口沿用旧角色矩阵兜底（sales 禁 /iam/* 与写 /approval-rules；其余角色仅 GET），
 * 防止漏标注的接口被默认放行。
 */
export const RequirePermission = (...keys: PermissionKey[]) => SetMetadata(PERMISSION_KEY, keys);

interface GuardRequest {
  method?: string;
  path?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  user?: { username?: string; roles?: string[] };
}

/** 去掉全局前缀 /api，返回如 '/iam/principals'、'/customers' */
function stripApiPrefix(path: string): string {
  return path.startsWith('/api/') ? path.slice(4) : path === '/api' ? '/' : path;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly iam: IamService,
    private readonly permissions: PermissionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [handler, context.getClass()]);
    if (isPublic) return true;
    const req = context.switchToHttp().getRequest<GuardRequest>();
    const method = String(req.method ?? '').toUpperCase();
    if (method === 'OPTIONS') return true;
    const rawAuth = req.headers?.authorization;
    const authorization = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    const principal = await this.iam.currentUser(authorization);
    req.user = { username: principal.username, roles: principal.roles };

    if (principal.roles.includes('admin')) return true;

    const required = this.reflector.getAllAndOverride<PermissionKey[] | undefined>(PERMISSION_KEY, [
      handler,
      context.getClass(),
    ]);
    if (required !== undefined) {
      if (required.length === 0) return true;
      const granted = await this.permissions.resolvePermissions(principal.roles);
      if (required.some((key) => this.permissions.hasPermission(granted, key))) return true;
      throw new DomainError('FORBIDDEN', '当前角色没有该操作的权限', 403);
    }

    // 未标注接口的兜底：旧角色矩阵
    const path = stripApiPrefix(req.path ?? req.url?.split('?')[0] ?? '');
    if (principal.roles.includes('sales')) {
      if (path === '/iam' || path.startsWith('/iam/')) {
        throw new DomainError('FORBIDDEN', '销售角色不可管理用户', 403);
      }
      if (path.startsWith('/approval-rules') && method !== 'GET') {
        throw new DomainError('FORBIDDEN', '销售角色不可改审批规则', 403);
      }
      return true;
    }
    if (method !== 'GET') {
      throw new DomainError('FORBIDDEN', '只读角色不可写', 403);
    }
    return true;
  }
}
