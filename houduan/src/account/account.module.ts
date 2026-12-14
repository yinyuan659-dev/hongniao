import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ImModule } from '../im/im.module';
import { EventModule } from '../event/event.module';
import { AccountController } from './account.controller';
import { AccountService } from './account.service';

/** Closing one's own account ("注销账号", 2026-12-14): see account.rules.ts */
@Module({
  imports: [AuthModule, ImModule, EventModule],
  controllers: [AccountController],
  providers: [AccountService],
})
export class AccountModule {}
