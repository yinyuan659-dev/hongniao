import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../admin/admin.guard';
import { OpsService } from './ops.service';

/**
 * Server panel (back office → 系统 → 服务器面板, 2026-12-15). Administrators only. Everything here only reads the server,
 * except PUT config, which changes the alarm thresholds (sys_setting ops_config).
 * Call nodes are managed with the existing /admin/srs-nodes endpoints (admin.controller.ts).
 */
@Controller('admin/ops')
@UseGuards(AdminGuard)
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  /** The whole panel: overall level, every check, the call nodes, open alarms and their history, upgrade advice, thresholds, the last 24 hours */
  @Get('overview')
  overview() {
    return this.ops.overview();
  }

  /** Samples (one every 5 minutes) of the last ?hours= hours, at most 14 days */
  @Get('history')
  history(@Query('hours') hours?: string) {
    return this.ops.history(Number(hours ?? 24));
  }

  /** { alerts, bad }: the red number on the menu */
  @Get('badge')
  badge() {
    return this.ops.badge();
  }

  @Get('config')
  config() {
    return this.ops.config(true);
  }

  /** Any subset of the thresholds, whole numbers: { diskWarnGb: 20, hostMbps: 100, … } (ops.rules.ts OPS_FIELDS) */
  @Put('config')
  setConfig(@Body() body: Record<string, unknown>) {
    return this.ops.setConfig(body);
  }
}
