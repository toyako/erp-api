import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuditEvent, AuditEventListQuery } from '@erp/contracts';
import { DatabasePort, type Page } from '../domain/ports';
import { TENANT_ID } from '../domain/tenant';

/**
 * 操作审计：写入（AuditInterceptor 成功写请求后调用）与列表查询。
 * 此前拦截器与 controller 都直连 DatabasePort，2026-12-13 架构整改
 * 收口到 application 层，interface 层不再碰端口。
 */
@Injectable()
export class AuditService {
  constructor(private readonly db: DatabasePort) {}

  async record(input: {
    actorId: string;
    action: string;
    targetType: string;
    targetId: string | null;
    detail: string;
  }): Promise<void> {
    const event: AuditEvent = {
      id: randomUUID(),
      tenantId: TENANT_ID,
      actorId: input.actorId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      payload: { detail: input.detail },
      createdAt: new Date().toISOString(),
    };
    await this.db.saveAuditEvent(event);
  }

  listEvents(params: AuditEventListQuery): Promise<Page<AuditEvent>> {
    return this.db.listAuditEvents(params);
  }
}
