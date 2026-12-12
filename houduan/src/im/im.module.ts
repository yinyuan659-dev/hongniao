import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ConnectionRegistry } from './connection.registry';
import { ImController } from './im.controller';
import { ImGateway } from './im.gateway';
import { ImService } from './im.service';
import { MessageService } from './message.service';
import { UploadModule } from '../upload/upload.module';
import { GroupService } from './group.service';
import { WatchRegistry } from './watch.registry';
import { PushController } from '../push/push.controller';
import { PushService } from '../push/push.service';

@Module({
  imports: [AuthModule, UploadModule],
  // Phone push (src/push/) is registered here: it needs the registry, and everything that notifies people already imports this module
  controllers: [ImController, PushController],
  providers: [ConnectionRegistry, WatchRegistry, GroupService, ImService, ImGateway, MessageService, PushService],
  exports: [ConnectionRegistry, WatchRegistry, GroupService, ImService, MessageService, PushService],
})
export class ImModule {}
