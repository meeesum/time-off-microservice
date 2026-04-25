import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { TimeOffRequest } from './request.entity';
import { TimeOffRequestService } from './request.service';

@ApiTags('admin')
@Controller('admin')
export class AdminController {
  constructor(private readonly service: TimeOffRequestService) {}

  @Get('conflicts')
  async conflicts(): Promise<TimeOffRequest[]> {
    return this.service.listConflicts();
  }
}
