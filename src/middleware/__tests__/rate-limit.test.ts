import { EventEmitter } from 'events';
import jwt from 'jsonwebtoken';
import { rateLimit, accountOf, clientIp } from '../rate-limit';

type Res = EventEmitter & { statusCode: number; status: jest.Mock; json: jest.Mock; setHeader: jest.Mock };
const mkRes = (): Res => {
  const r = new EventEmitter() as Res;
  r.statusCode = 200;
  r.status = jest.fn((c: number) => { r.statusCode = c; return r; });
  r.json = jest.fn(() => r);
  r.setHeader = jest.fn();
  return r;
};
const mkReq = (ip: string, body: Record<string, unknown> = {}, xff?: string) =>
  ({ ip, body, headers: xff ? { 'x-forwarded-for': xff } : {}, socket: {} }) as any;

/** Run one request through the limiter; `outcome` is the handler's status. Returns status seen. */
function hit(mw: ReturnType<typeof rateLimit>, req: any, outcome: number): number {
  const res = mkRes();
  let passed = false;
  mw(req, res as any, () => { passed = true; });
  if (!passed) return res.statusCode; // limiter answered (429)
  res.statusCode = outcome;
  res.emit('finish');
  return outcome;
}

describe('rate-limit', () => {
  it('uses req.ip, ignoring a client-supplied X-Forwarded-For', () => {
    expect(clientIp(mkReq('10.0.0.9', {}, '127.0.0.1, 1.2.3.4'))).toBe('10.0.0.9');
  });

  it('counts every failure status, not just 401/403 (a 400/500 no longer resets)', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 3 });
    const req = mkReq('1.1.1.1', { employeeId: 'E1' });
    expect(hit(mw, req, 401)).toBe(401);
    expect(hit(mw, req, 400)).toBe(400); // used to clear the counter
    expect(hit(mw, req, 500)).toBe(500);
    expect(hit(mw, req, 200)).toBe(429); // blocked even though this one would succeed
  });

  it('a genuine 2xx clears the counters', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 3 });
    const req = mkReq('1.1.1.2', { employeeId: 'E2' });
    hit(mw, req, 401); hit(mw, req, 401);
    hit(mw, req, 200);
    expect(hit(mw, req, 401)).toBe(401);
    expect(hit(mw, req, 401)).toBe(401);
    expect(hit(mw, req, 401)).toBe(401);
    expect(hit(mw, req, 401)).toBe(429);
  });

  it('blocks the same account from a new IP (per-account key)', () => {
    const mw = rateLimit({ windowMs: 60_000, max: 2 });
    hit(mw, mkReq('2.2.2.1', { phoneNumber: '9999999999' }), 401);
    hit(mw, mkReq('2.2.2.2', { phoneNumber: '9999999999' }), 401);
    expect(hit(mw, mkReq('2.2.2.3', { phoneNumber: '9999999999' }), 200)).toBe(429);
    // a different account from a fresh IP is unaffected
    expect(hit(mw, mkReq('2.2.2.4', { phoneNumber: '8888888888' }), 200)).toBe(200);
  });

  it('keys MFA/challenge steps on the user inside the challenge token', () => {
    const t1 = jwt.sign({ id: 77, purpose: 'login_challenge' }, 'x'.repeat(32));
    const t2 = jwt.sign({ id: 77, purpose: 'login_challenge', n: 2 }, 'x'.repeat(32));
    expect(accountOf({ body: { challengeToken: t1 } } as any)).toBe('uid:77');
    const mw = rateLimit({ windowMs: 60_000, max: 2 });
    hit(mw, mkReq('3.3.3.3', { challengeToken: t1, code: '000000' }), 401);
    hit(mw, mkReq('3.3.3.4', { challengeToken: t2, code: '000001' }), 401); // fresh token, new IP
    expect(hit(mw, mkReq('3.3.3.5', { challengeToken: t2, code: '000002' }), 200)).toBe(429);
  });

  it("'all' mode counts every request", () => {
    const mw = rateLimit({ windowMs: 60_000, max: 2, mode: 'all' });
    const req = mkReq('4.4.4.4');
    expect(hit(mw, req, 200)).toBe(200);
    expect(hit(mw, req, 200)).toBe(200);
    expect(hit(mw, req, 200)).toBe(429);
  });
});
