import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../ai/ai.module';
import { ImModule } from '../im/im.module';
import { UploadModule } from '../upload/upload.module';
import { AdminGuard } from '../admin/admin.guard';
import { PayAdminController, PayController } from './pay.controller';
import { PayService } from './pay.service';
import { PayeeService } from './payee.service';
import { TripPayAdminController, TripPayController } from './trip-pay.controller';
import { TripPayService } from './trip-pay.service';

/**
 * 支付。
 *   第 1 步：充值牵豆（支付宝电脑网站支付 / 手机网站支付）——pay.service.ts、pay.core.ts。牵豆的加减用 AiModule 里现成的 AiWalletService。
 *   第 2 步：收款方式 + 领队用自己的收款码收旅行款（手动确认，钱不经过平台）——payee.service.ts、trip-pay.service.ts。
 *           推送用 ImModule 的连接表，收款码和付款截图放在 UploadModule 的私有存储里。
 */
@Module({
  imports: [AuthModule, AiModule, ImModule, UploadModule],
  controllers: [PayController, PayAdminController, TripPayController, TripPayAdminController],
  providers: [PayService, PayeeService, TripPayService, AdminGuard],
})
export class PayModule {}
