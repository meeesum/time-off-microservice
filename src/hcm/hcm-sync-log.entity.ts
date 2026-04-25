import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export enum HcmDirection {
  OUT = 'OUT',
  IN = 'IN',
}

@Entity('hcm_sync_logs')
@Index('ix_log_request', ['requestId'])
export class HcmSyncLog {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 8 })
  direction!: HcmDirection;

  @Column({ type: 'varchar', length: 64, nullable: true })
  requestId?: string | null;

  @Column({ type: 'text' })
  payload!: string;

  @Column({ type: 'integer', nullable: true })
  responseStatus?: number | null;

  @Column({ type: 'text', nullable: true })
  responseBody?: string | null;

  @CreateDateColumn()
  createdAt!: Date;
}
