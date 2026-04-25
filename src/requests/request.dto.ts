import { IsDateString, IsInt, IsOptional, IsString, Min } from 'class-validator';

export class CreateRequestDto {
  @IsInt()
  employeeId!: number;

  @IsInt()
  locationId!: number;

  @IsString()
  leaveType!: string;

  @IsDateString()
  startDate!: string;

  @IsDateString()
  endDate!: string;

  @IsInt()
  @Min(1)
  days!: number;
}

export class ListRequestsQuery {
  @IsOptional()
  @IsInt()
  employeeId?: number;

  @IsOptional()
  @IsString()
  status?: string;
}
