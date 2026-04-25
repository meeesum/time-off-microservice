import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOkResponse, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CreateRequestDto } from './request.dto';
import { TimeOffRequest } from './request.entity';
import { TimeOffRequestService } from './request.service';

@ApiTags('requests')
@Controller('requests')
export class TimeOffRequestController {
  constructor(private readonly service: TimeOffRequestService) {}

  @Post()
  @ApiResponse({ status: 201, description: 'APPROVED' })
  @ApiResponse({ status: 202, description: 'Pending HCM sync' })
  @ApiResponse({ status: 400, description: 'Rejected / invalid' })
  async create(
    @Body() dto: CreateRequestDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TimeOffRequest> {
    const result = await this.service.createRequest(dto);
    res.status(result.statusCode);
    return result.request;
  }

  @Get(':id')
  async getOne(@Param('id') id: string): Promise<TimeOffRequest> {
    return this.service.findById(id);
  }

  @Get()
  async list(
    @Query('employeeId') employeeId?: string,
    @Query('status') status?: string,
  ): Promise<TimeOffRequest[]> {
    return this.service.list({
      employeeId: employeeId ? Number(employeeId) : undefined,
      status,
    });
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@Param('id') id: string): Promise<TimeOffRequest> {
    return this.service.cancel(id);
  }
}
