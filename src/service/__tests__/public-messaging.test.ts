/**
 * Public (website) messaging guards: an anonymous caller must not be able to
 * choose who receives a WhatsApp/SMS/email or put links/arbitrary text in it.
 */
const sendGoBuzzMessage = jest.fn().mockResolvedValue({ data: {} });
jest.mock('../../api/whatsapp/whatsapp.controller', () => ({
  sendGoBuzzMessage: (...a: unknown[]) => sendGoBuzzMessage(...a),
  formatGoBuzzNumber: (p: string) => {
    const d = (p || '').replace(/\D/g, '');
    return d.length === 10 ? `91${d}` : d;
  },
}));
const axiosGet = jest.fn().mockResolvedValue({ data: {} });
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: unknown[]) => axiosGet(...a) } }));

import {
  cleanPersonName,
  cleanLabel,
  cleanPrefix,
  cleanIndianMobile,
  isOtpCode,
  allowPublicHit,
  websiteEmailRecipients,
  websiteLeadWhatsappNumbers,
  sendPublicBookingAck,
  sendPublicDoorstepAck,
} from '../public-messaging';

beforeEach(() => {
  sendGoBuzzMessage.mockClear();
  axiosGet.mockClear();
  delete process.env.WEBSITE_ALLOWED_EMAILS;
  delete process.env.WEBSITE_LEAD_WHATSAPP_NUMBERS;
});

describe('text cleaners', () => {
  it('reduces a name to letters — no links, digits or symbols', () => {
    expect(cleanPersonName('Ravi Kumar')).toBe('Ravi Kumar');
    expect(cleanPersonName("D'Souza-Rao")).toBe("D'Souza-Rao");
    expect(cleanPersonName('ರವಿ ಕುಮಾರ್')).toBe('ರವಿ ಕುಮಾರ್');
    expect(cleanPersonName('Win now http://evil.example/x?y=1')).toBe('Win now http evil example x y');
    expect(cleanPersonName('call 9876543210 bit.ly/abc')).toBe('call bit ly abc');
    expect(cleanPersonName('a'.repeat(200))).toHaveLength(60);
  });
  it('labels keep digits but lose dots and slashes', () => {
    expect(cleanLabel('Master Health Check (Gold) + ECG')).toBe('Master Health Check (Gold) + ECG');
    expect(cleanLabel('visit evil.com/pay')).toBe('visit evil com pay');
  });
  it('prefix is one of the known titles or empty', () => {
    expect(cleanPrefix('Mrs.')).toBe('Mrs.');
    expect(cleanPrefix('mr')).toBe('Mr.');
    expect(cleanPrefix('Visit evil.com')).toBe('');
  });
  it('mobile numbers normalise to 91 + 10 digits', () => {
    expect(cleanIndianMobile('9876543210')).toBe('919876543210');
    expect(cleanIndianMobile('+91 98765 43210')).toBe('919876543210');
    expect(cleanIndianMobile('09876543210')).toBe('919876543210');
    expect(cleanIndianMobile('12345')).toBeNull();
    expect(cleanIndianMobile('5876543210')).toBeNull();
    expect(cleanIndianMobile('447911123456')).toBeNull();
  });
  it('OTP must be 4–6 digits', () => {
    expect(isOtpCode('1234')).toBe(true);
    expect(isOtpCode(123456)).toBe(true);
    expect(isOtpCode('12a4')).toBe(false);
    expect(isOtpCode('visit evil.com')).toBe(false);
  });
});

describe('allowPublicHit', () => {
  it('allows max hits per window, then refuses', () => {
    const key = `t:${Math.random()}`;
    expect([1, 2, 3].map(() => allowPublicHit(key, 3, 60_000))).toEqual([true, true, true]);
    expect(allowPublicHit(key, 3, 60_000)).toBe(false);
  });
});

describe('website recipients', () => {
  it('keeps only hospital inboxes; falls back to the first one', () => {
    expect(websiteEmailRecipients(['PatientServices@rashtrotthanahospital.com', 'attacker@example.com']))
      .toEqual(['patientservices@rashtrotthanahospital.com']);
    expect(websiteEmailRecipients('victim@example.com')).toEqual(['patientservices@rashtrotthanahospital.com']);
    expect(websiteEmailRecipients(['frontoffice@rashtrotthanahospital.com', 'patientservices@rashtrotthanahospital.com']))
      .toHaveLength(2);
  });
  it('honours WEBSITE_ALLOWED_EMAILS', () => {
    process.env.WEBSITE_ALLOWED_EMAILS = 'leads@hospital.test';
    expect(websiteEmailRecipients('patientservices@rashtrotthanahospital.com')).toEqual(['leads@hospital.test']);
  });
  it('lead WhatsApp numbers must be on WEBSITE_LEAD_WHATSAPP_NUMBERS', () => {
    expect(websiteLeadWhatsappNumbers(['916382348092'])).toEqual([]);
    process.env.WEBSITE_LEAD_WHATSAPP_NUMBERS = '919000000001, 919000000002';
    expect(websiteLeadWhatsappNumbers(['919000000002', '916382348092'])).toEqual(['919000000002']);
  });
});

describe('sendPublicBookingAck', () => {
  it('website booking: request_appt WhatsApp + received SMS to the saved number, cleaned name', async () => {
    await sendPublicBookingAck(
      { patientName: 'Ravi http://x.y', prefix: 'Mr.', doctorName: 'Dr. Bhavya', phoneNumber: '9811111111' },
      'website',
    );
    expect(sendGoBuzzMessage).toHaveBeenCalledTimes(1);
    const wa = sendGoBuzzMessage.mock.calls[0][0];
    expect(wa.to).toBe('919811111111');
    expect(wa.template.name).toBe('request_appt');
    expect(wa.template.components[0].parameters.map((p: any) => p.text)).toEqual(['Mr. Ravi http x y', 'Dr. Bhavya']);
    expect(axiosGet).toHaveBeenCalledTimes(1);
    expect(String(axiosGet.mock.calls[0][0])).toContain('/919811111111/');
  });

  it('chatbot booking uses the chatbot template', async () => {
    await sendPublicBookingAck({ patientName: 'Asha', doctorName: 'Dr. X', phoneNumber: '9822222222' }, 'chatbot');
    expect(sendGoBuzzMessage.mock.calls[0][0].template.name).toBe('chatbot_appointment_received');
    expect(sendGoBuzzMessage.mock.calls[0][0].template.components[0].parameters[1].text).toBe('Appointment');
  });

  it('no message for an invalid number, and at most 3 per phone per day', async () => {
    await sendPublicBookingAck({ patientName: 'A', doctorName: 'D', phoneNumber: '123' }, 'website');
    expect(sendGoBuzzMessage).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) {
      await sendPublicBookingAck({ patientName: 'A', doctorName: 'D', phoneNumber: '9833333333' }, 'website');
    }
    expect(sendGoBuzzMessage).toHaveBeenCalledTimes(3);
  });

  it('never throws when the provider fails', async () => {
    sendGoBuzzMessage.mockRejectedValueOnce(new Error('down'));
    axiosGet.mockRejectedValueOnce(new Error('down'));
    await expect(
      sendPublicBookingAck({ patientName: 'B', doctorName: 'D', phoneNumber: '9844444444' }, 'website'),
    ).resolves.toBeUndefined();
  });
});

describe('sendPublicDoorstepAck', () => {
  it('only the two doorstep service names pass through', async () => {
    await sendPublicDoorstepAck('9855555555', 'Meena', 'Pharmacy');
    await sendPublicDoorstepAck('9866666666', 'Meena', 'Free money at evil.com');
    const services = sendGoBuzzMessage.mock.calls.map((c) => c[0].template.components[0].parameters[1].text);
    expect(services).toEqual(['Pharmacy', 'Doorstep Service']);
  });
});
