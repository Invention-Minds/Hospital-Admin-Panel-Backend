import type { Request, Response } from 'express';
import { publicDoctorView } from '../public-doctor-view';

const doctor = {
  id: 2,
  name: 'Dr. Bhavya',
  email: 'doc@example.com',
  phone_number: '919880000000',
  kmcNumber: 'KMC1',
  signUrl: 'https://x/sign.png',
  userId: 80,
  createdBy: '8',
  department: { id: 10, name: 'ENT', userId: 3 },
  bookedSlots: [
    { id: 1, doctorId: 2, date: '2020-01-01', time: '10:00', complete: true, appointmentId: 11, createdBy: '7' },
    { id: 2, doctorId: 2, date: '2999-01-01', time: '11:00', complete: false, appointmentId: 12, createdBy: '7' },
  ],
};

const run = (user?: object) => {
  const sent: unknown[] = [];
  const res = { json: (b: unknown) => { sent.push(b); return res; } } as unknown as Response;
  const next = jest.fn();
  publicDoctorView({ user } as unknown as Request, res, next);
  expect(next).toHaveBeenCalled();
  res.json([doctor]);
  return sent[0] as any[];
};

it('anonymous: no phone/email/KMC/sign/user ids, only future slots without appointment ids', () => {
  const [d] = run();
  expect(d).toEqual({
    id: 2,
    name: 'Dr. Bhavya',
    department: { id: 10, name: 'ENT' },
    bookedSlots: [{ id: 2, doctorId: 2, date: '2999-01-01', time: '11:00', complete: false }],
  });
});

it('staff: unchanged', () => {
  const [d] = run({ id: 1 });
  expect(d).toBe(doctor);
});
