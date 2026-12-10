import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { RateLimitGuard } from '../common/rate-limit.guard';
import { AiAgentService } from './ai.agent';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { EmbeddingService } from './embedding';
import { RagController } from './rag.controller';
import { RagService } from './rag.service';
import { RerankService } from './rerank';

@Module({
  // 和 TicketsModule 同理：JwtAuthGuard 依赖 AuthModule 导出的 JwtService
  imports: [AuthModule],
  controllers: [AiController, RagController],
  // PrismaModule / RedisModule / ConfigModule 都是 @Global，不用在这里 import
  providers: [AiService, AiAgentService, EmbeddingService, RerankService, RagService, RateLimitGuard],
})
export class AiModule {}
