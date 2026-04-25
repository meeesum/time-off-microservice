import { AdminController } from '../../src/requests/admin.controller';
import { BalanceController } from '../../src/balances/balance.controller';
import { BalanceService } from '../../src/balances/balance.service';
import { TimeOffRequestController } from '../../src/requests/request.controller';
import { TimeOffRequestService } from '../../src/requests/request.service';
import { RequestStatus } from '../../src/requests/request.entity';

describe('thin controller wrappers', () => {
  it('AdminController.conflicts delegates', async () => {
    const svc = { listConflicts: jest.fn().mockResolvedValue([{ id: 'c1' }]) } as unknown as TimeOffRequestService;
    const c = new AdminController(svc);
    const out = await c.conflicts();
    expect(out).toEqual([{ id: 'c1' }]);
  });

  it('BalanceController.list delegates', async () => {
    const svc = { listForEmployee: jest.fn().mockResolvedValue([{ employeeId: 1 } as any]) } as unknown as BalanceService;
    const c = new BalanceController(svc);
    const out = await c.list(1);
    expect(out).toEqual([{ employeeId: 1 }]);
  });

  it('TimeOffRequestController create sets status code (201/202/400)', async () => {
    const svc = {
      createRequest: jest.fn(),
      findById: jest.fn(),
      list: jest.fn(),
      cancel: jest.fn(),
    } as unknown as TimeOffRequestService;
    const c = new TimeOffRequestController(svc);

    const res = { status: jest.fn() } as any;
    (svc.createRequest as jest.Mock).mockResolvedValueOnce({ statusCode: 201, request: { id: 'a', status: RequestStatus.APPROVED } });
    await c.create({} as any, res);
    expect(res.status).toHaveBeenCalledWith(201);

    (svc.createRequest as jest.Mock).mockResolvedValueOnce({ statusCode: 202, request: { id: 'b', status: RequestStatus.PENDING_HCM_SYNC } });
    await c.create({} as any, res);
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('TimeOffRequestController list parses optional filters', async () => {
    const svc = { list: jest.fn().mockResolvedValue([]) } as unknown as TimeOffRequestService;
    const c = new TimeOffRequestController(svc);
    await c.list();
    expect(svc.list).toHaveBeenCalledWith({ employeeId: undefined, status: undefined });
    await c.list('5', 'APPROVED');
    expect(svc.list).toHaveBeenCalledWith({ employeeId: 5, status: 'APPROVED' });
  });

  it('TimeOffRequestController getOne / cancel delegate', async () => {
    const svc = {
      findById: jest.fn().mockResolvedValue({ id: 'x' }),
      cancel: jest.fn().mockResolvedValue({ id: 'x', status: RequestStatus.CANCELLED }),
    } as unknown as TimeOffRequestService;
    const c = new TimeOffRequestController(svc);
    expect(await c.getOne('x')).toEqual({ id: 'x' });
    expect((await c.cancel('x')).status).toBe(RequestStatus.CANCELLED);
  });
});
