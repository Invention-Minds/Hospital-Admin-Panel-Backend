import { verifyWebhookSecret, timingSafeEqual } from '../webhook-secret';

const run = (headers: Record<string, string>) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  verifyWebhookSecret('TEST_WEBHOOK_SECRET')({ headers } as any, res, next);
  return { res, next };
};

describe('verifyWebhookSecret', () => {
  const saved = process.env.TEST_WEBHOOK_SECRET;
  afterEach(() => {
    if (saved === undefined) delete process.env.TEST_WEBHOOK_SECRET;
    else process.env.TEST_WEBHOOK_SECRET = saved;
  });

  it('fails CLOSED (503) when the secret is not configured', () => {
    delete process.env.TEST_WEBHOOK_SECRET;
    const { res, next } = run({ 'x-webhook-secret': 'anything' });
    expect(res.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
  });

  it('401 on a missing or wrong secret', () => {
    process.env.TEST_WEBHOOK_SECRET = 's3cret-value';
    expect(run({}).res.status).toHaveBeenCalledWith(401);
    expect(run({ 'x-webhook-secret': 's3cret-valuX' }).res.status).toHaveBeenCalledWith(401);
    expect(run({ 'x-webhook-secret': 's3cret' }).res.status).toHaveBeenCalledWith(401);
  });

  it('passes with the right secret', () => {
    process.env.TEST_WEBHOOK_SECRET = 's3cret-value';
    const { res, next } = run({ 'x-webhook-secret': 's3cret-value' });
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('timingSafeEqual handles different lengths without throwing', () => {
    expect(timingSafeEqual('a', 'abc')).toBe(false);
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
  });
});
