import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminGuard } from '../admin/admin.guard';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';

/** Server panel (2026-12-15): traffic, call nodes, security check-list, disk, alarms, when to upgrade. See ops.rules.ts. */
@Module({
  // AuthModule: the JwtService AdminGuard needs (same as admin.module.ts)
  imports: [AuthModule],
  controllers: [OpsController],
  providers: [OpsService, AdminGuard],
})
export class OpsModule {}
