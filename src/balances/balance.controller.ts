import { Controller, Get, ParseIntPipe, Query } from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { BalanceService, BalanceView } from './balance.service';

@ApiTags('balances')
@Controller('balances')
export class BalanceController {
  constructor(private readonly balances: BalanceService) {}

  @Get()
  @ApiQuery({ name: 'employeeId', type: Number })
  @ApiOkResponse({ description: 'Balances for an employee' })
  async list(
    @Query('employeeId', ParseIntPipe) employeeId: number,
  ): Promise<BalanceView[]> {
    return this.balances.listForEmployee(employeeId);
  }
}
