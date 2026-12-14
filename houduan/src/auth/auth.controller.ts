import { Body, Controller, Headers, Post } from '@nestjs/common';
import { Throttle } from '../common/rate-limit.guard';
import { AuthService } from './auth.service';
import { AccountLoginDto, EnterDto, RegisterDto } from './auth.dto';

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  /** 启动进入：设备已注册则直接恢复登录，未注册返回 registered=false */
  @Post('enter')
  @Throttle(30, 60)
  enter(@Body() dto: EnterDto, @Headers('user-agent') ua?: string) {
    return this.auth.enter(dto.deviceId, ua ?? '');
  }

  /**
   * Log in with the 11-digit account number: only accounts an administrator put on the list (account-login.rules.ts).
   * Answers like enter: { registered: true, token, did, user }. Few tries per address: there is no password behind the number.
   */
  @Post('account')
  @Throttle(8, 600)
  account(@Body() dto: AccountLoginDto, @Headers('user-agent') ua?: string) {
    return this.auth.accountLogin(dto.deviceId, dto.account, ua ?? '');
  }

  /** 一机一号注册：昵称+年纪+性别+头像，无密码；附带邀请归因（返回 inviter） */
  @Post('register')
  @Throttle(10, 3600)
  register(@Body() dto: RegisterDto) {
    return this.auth.register(dto);
  }
}
