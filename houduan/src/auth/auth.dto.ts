import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, Length, Max, Min } from 'class-validator';

export class EnterDto {
  @IsString()
  @IsNotEmpty()
  @Length(8, 80)
  deviceId!: string;
}

/** Log in with the 11-digit account number (account-login.rules.ts) */
export class AccountLoginDto {
  @IsString()
  @IsNotEmpty()
  @Length(8, 80)
  deviceId!: string;

  @IsString()
  @Length(11, 11)
  account!: string;
}

export class RegisterDto {
  @IsString()
  @IsNotEmpty()
  @Length(8, 80)
  deviceId!: string;

  @IsString()
  @Length(1, 30)
  nickname!: string;

  @IsInt()
  @Min(18)
  @Max(99)
  age!: number;

  /** 1=男 2=女，注册后锁定 */
  @IsIn([1, 2])
  gender!: number;

  @IsOptional()
  @IsString()
  avatar?: string;

  /** Invite code (the inviter's 6-digit ID, optional). Given → the new user is recorded under that inviter. Not given → no inviter (IP-based guessing was removed 2026-12-12); the user can fill it in later under "Me → My inviter". */
  @IsOptional()
  @IsString()
  @Length(1, 20)
  inviteCode?: string;
}
