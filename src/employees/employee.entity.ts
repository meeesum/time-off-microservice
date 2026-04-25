import { Column, Entity, PrimaryGeneratedColumn, Unique } from 'typeorm';

@Entity('employees')
@Unique('uniq_employee_external', ['externalEmployeeId'])
export class Employee {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 64 })
  externalEmployeeId!: string;

  @Column({ type: 'varchar', length: 200 })
  name!: string;

  @Column({ type: 'boolean', default: true })
  active!: boolean;
}
