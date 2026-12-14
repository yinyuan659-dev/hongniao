import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../ai/ai.module';
import { ImModule } from '../im/im.module';
import { UploadModule } from '../upload/upload.module';
import { AdminGuard } from '../admin/admin.guard';
import { IapAdminController, IapController, IapNotifyController } from './iap.controller';
import { IapService } from './iap.service';
import { PayAdminController, PayController } from './pay.controller';
import { PayService } from './pay.service';
import { PayeeService } from './payee.service';
import { TripPayAdminController, TripPayController } from './trip-pay.controller';
import { TripPayService } from './trip-pay.service';
import { MarryAdminController, MarryController } from '../marry/marry.controller';
import { MarryService } from '../marry/marry.service';

/**
 * 支付。
 *   第 1 步：充值牵豆（支付宝电脑网站支付 / 手机网站支付）——pay.service.ts、pay.core.ts。牵豆的加减用 AiModule 里现成的 AiWalletService。
 *   第 2 步：收款方式 + 领队用自己的收款码收旅行款（手动确认，钱不经过平台）——payee.service.ts、trip-pay.service.ts。
 *           推送用 ImModule 的连接表，收款码和付款截图放在 UploadModule 的私有存储里。
 *   iPhone 内购（充牵豆）：服务器这一半——iap.rules.ts（核对苹果凭证）、iap.core.ts（流程）、iap.service.ts、iap.controller.ts。
 *           App 里调苹果购买的那一半在 iOS 工程里（Mac 那边做），两边的约定见 ios/对接约定-内购与推送.md。
 *   Marriage confirmation, thank-you payments ("谢媒"), referral rewards (2026-12-12): src/marry/, registered here because a thank-you
 *           is a platform order settled by pay.core.ts and the reward is written when that order is paid.
 */
@Module({
  imports: [AuthModule, AiModule, ImModule, UploadModule],
  controllers: [PayController, PayAdminController, TripPayController, TripPayAdminController, IapController, IapNotifyController, IapAdminController, MarryController, MarryAdminController],
  providers: [PayService, PayeeService, TripPayService, IapService, MarryService, AdminGuard],
})
export class PayModule {}
