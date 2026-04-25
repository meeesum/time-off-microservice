import { Column, Entity, PrimaryGeneratedColumn, Unique } from 'typeorm';

@Entity('locations')
@Unique('uniq_location_external', ['externalLocationId'])
export class Location {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 64 })
  externalLocationId!: string;

  @Column({ type: 'varchar', length: 200 })
  name!: string;
}
