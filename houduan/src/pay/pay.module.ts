import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../ai/ai.module';
import { AdminGuard } from '../admin/admin.guard';
import { PayAdminController, PayController } from './pay.controller';
import { PayService } from './pay.service';

/** 支付（第 1 步：充值牵豆，支付宝电脑网站支付 / 手机网站支付）。牵豆的加减用 AiModule 里现成的 AiWalletService */
@Module({
  imports: [AuthModule, AiModule],
  controllers: [PayController, PayAdminController],
  providers: [PayService, AdminGuard],
})
export class PayModule {}
