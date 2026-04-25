import {
  Column,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  VersionColumn,
} from 'typeorm';

@Entity('time_off_balances')
@Unique('uniq_balance_emp_loc_type', ['employeeId', 'locationId', 'leaveType'])
@Index('ix_balance_emp', ['employeeId'])
export class TimeOffBalance {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'integer' })
  employeeId!: number;

  @Column({ type: 'integer' })
  locationId!: number;

  @Column({ type: 'varchar', length: 32 })
  leaveType!: string;

  /** What HCM thinks the employee has. Webhook overwrites this. */
  @Column({ type: 'real', default: 0 })
  balanceDays!: number;

  /**
   * Days reserved by PENDING_HCM_SYNC requests, not yet settled.
   * Visible balance in the UI = balanceDays - heldDays.
   */
  @Column({ type: 'real', default: 0 })
  heldDays!: number;

  @Column({ type: 'datetime', nullable: true })
  hcmUpdatedAt?: Date | null;

  /** Optimistic locking — TypeORM bumps this on every save. */
  @VersionColumn()
  version!: number;
}
