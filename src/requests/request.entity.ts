import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum RequestStatus {
  PENDING_HCM_SYNC = 'PENDING_HCM_SYNC',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CONFLICTED = 'CONFLICTED',
  CANCELLED = 'CANCELLED',
}

@Entity('time_off_requests')
@Index('ix_request_status', ['status'])
@Index('ix_request_emp', ['employeeId'])
@Index('ix_request_balance_key', ['employeeId', 'locationId', 'leaveType'])
export class TimeOffRequest {
  /** UUID — also serves as the HCM Idempotency-Key. */
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id!: string;

  @Column({ type: 'integer' })
  employeeId!: number;

  @Column({ type: 'integer' })
  locationId!: number;

  @Column({ type: 'varchar', length: 32 })
  leaveType!: string;

  @Column({ type: 'date' })
  startDate!: string;

  @Column({ type: 'date' })
  endDate!: string;

  @Column({ type: 'real' })
  days!: number;

  @Column({ type: 'varchar', length: 32 })
  status!: RequestStatus;

  @Column({ type: 'varchar', length: 128, nullable: true })
  hcmReference?: string | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  failureReason?: string | null;

  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  @Column({ type: 'datetime', nullable: true })
  lastAttemptAt?: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
