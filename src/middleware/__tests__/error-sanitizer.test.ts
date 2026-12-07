import { sanitizeErrorResponses, finalErrorHandler } from '../error-sanitizer';

const run = (status: number, body: unknown) => {
  let sent: any;
  const res: any = { statusCode: status, json: (b: unknown) => { sent = b; return res; } };
  sanitizeErrorResponses({ method: 'GET', originalUrl: '/x' } as any, res, () => {});
  res.json(body);
  return sent;
};

describe('error-sanitizer', () => {
  let err: jest.SpyInstance;
  beforeAll(() => { err = jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterAll(() => err.mockRestore());

  it('replaces internal 5xx messages with a generic one + ref', () => {
    const out = run(500, { error: 'Invalid `prisma.patient.update()` invocation:\nUnique constraint failed on the fields: (`phone`)' });
    expect(out.error).toBe('Internal server error');
    expect(out.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(out)).not.toMatch(/prisma|constraint/);
  });

  it('removes raw error objects and stack/meta at any status', () => {
    const prismaErr = { code: 'P2002', meta: { target: ['phone'] }, clientVersion: '5.x' };
    const out = run(500, { message: 'Error deleting patient', error: prismaErr, stack: 'at x (y.ts:1)' });
    expect(out.message).toBe('Error deleting patient'); // plain business text survives
    expect(out).not.toHaveProperty('stack');
    expect(out).not.toHaveProperty('error'); // the raw object is gone
    expect(out.ref).toMatch(/^[0-9a-f]{8}$/);
    const four = run(400, { error: { name: 'ValidationError', details: 'x' }, meta: {} });
    expect(four).toEqual({ error: 'Request failed' });
  });

  it('keeps short business messages and leaves 2xx / 4xx text alone', () => {
    expect(run(500, { error: 'Slot already booked' })).toEqual({ error: 'Slot already booked' });
    expect(run(404, { message: 'Patient not found' })).toEqual({ message: 'Patient not found' });
    expect(run(200, { error: 'TypeError: x is undefined', data: 1 })).toEqual({ error: 'TypeError: x is undefined', data: 1 });
  });

  it('final handler: JSON for bad JSON, big bodies and thrown errors', () => {
    const mk = () => { const r: any = { headersSent: false, status: jest.fn(() => r), json: jest.fn(() => r) }; return r; };
    const r1 = mk(); finalErrorHandler({ type: 'entity.parse.failed' }, { method: 'POST', originalUrl: '/x' } as any, r1, () => {});
    expect(r1.status).toHaveBeenCalledWith(400);
    const r2 = mk(); finalErrorHandler({ type: 'entity.too.large' }, { method: 'POST', originalUrl: '/x' } as any, r2, () => {});
    expect(r2.status).toHaveBeenCalledWith(413);
    const r3 = mk(); finalErrorHandler(new Error('db down at host 10.0.0.1'), { method: 'GET', originalUrl: '/x' } as any, r3, () => {});
    expect(r3.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(r3.json.mock.calls[0][0])).not.toContain('10.0.0.1');
  });
});
