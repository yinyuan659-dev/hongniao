import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AiModule } from '../ai/ai.module';
import { ImModule } from '../im/im.module';
import { EventController } from './event.controller';
import { EventService } from './event.service';
import { PlaceService } from './place.service';

/** 同城相亲活动（第 3 步）。后台接口在 admin.controller.ts 里（AdminModule 引这个模块）。 */
@Module({
  imports: [AuthModule, AiModule, ImModule],
  controllers: [EventController],
  providers: [EventService, PlaceService],
  exports: [EventService],
})
export class EventModule {}
