import {
  assertMailFromValid,
  HttpMailer,
  LogMailer,
  mailerFromEnv,
  UnconfiguredMailer,
  paymentConfirmedMail,
  paymentHeldMail,
  referralEarnedMail,
} from './mailer';

describe('mailerFromEnv', () => {
  it('uses the HTTP relay when a webhook is configured', () => {
    expect(mailerFromEnv({ MAIL_WEBHOOK_URL: 'https://relay.example/send', NODE_ENV: 'production' })).toBeInstanceOf(HttpMailer);
  });

  it('uses the logging mailer in development', () => {
    expect(mailerFromEnv({ NODE_ENV: 'development' })).toBeInstanceOf(LogMailer);
  });

  it('never falls back to logging in production', () => {
    expect(mailerFromEnv({ NODE_ENV: 'production' })).toBeInstanceOf(UnconfiguredMailer);
  });

  it.each([undefined, 'staging', 'preview', 'test', 'Development', 'prod'])(
    'does not log mail bodies when NODE_ENV is %p',
    (nodeEnv) => {
      const mailer = mailerFromEnv(nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv });
      expect(mailer).not.toBeInstanceOf(LogMailer);
      expect(mailer).toBeInstanceOf(UnconfiguredMailer);
    },
  );

  it('uses the logging mailer outside development only on explicit opt-in', () => {
    expect(mailerFromEnv({ NODE_ENV: 'staging', MAIL_LOG_FALLBACK: 'true' })).toBeInstanceOf(LogMailer);
    expect(mailerFromEnv({ NODE_ENV: 'staging', MAIL_LOG_FALLBACK: '1' })).toBeInstanceOf(UnconfiguredMailer);
  });

  it('never logs in production, even with the opt-in flag', () => {
    expect(mailerFromEnv({ NODE_ENV: 'production', MAIL_LOG_FALLBACK: 'true' })).toBeInstanceOf(UnconfiguredMailer);
  });
});

describe('UnconfiguredMailer', () => {
  it('never writes the message body, which may carry a reset token', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const secret = 'https://app.example/reset?token=SECRET-RESET-TOKEN';
      await mailerFromEnv({ NODE_ENV: 'staging' }).send({ to: 'a@b.co', subject: 'Reset your password', text: secret });
      const written = [...log.mock.calls, ...error.mock.calls].flat().join('\n');
      expect(written).not.toContain('SECRET-RESET-TOKEN');
      expect(written).toContain('NOT SENT');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe('HttpMailer', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('posts the message with a bearer token and throws on a non-2xx relay response', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response('nope', { status: 500 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const mailer = new HttpMailer('https://relay.example/send', 'secret-token');
    await expect(mailer.send({ to: 'a@b.co', subject: 's', text: 't' })).rejects.toThrow(/500/);
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(init.body)).toEqual({ to: 'a@b.co', subject: 's', text: 't' });
  });
});

describe('assertMailFromValid', () => {
  const provider = { MAIL_WEBHOOK_URL: 'https://api.resend.com/emails', NODE_ENV: 'production' };

  it.each(['no-reply@example.com', 'Konfirm <no-reply@mail.example.com>', '  no-reply@example.com  '])(
    'accepts %p',
    (from) => {
      expect(() => assertMailFromValid({ ...provider, MAIL_FROM: from })).not.toThrow();
    },
  );

  it.each([undefined, '', '   '])('refuses a configured provider with MAIL_FROM %p', (from) => {
    expect(() => assertMailFromValid({ ...provider, MAIL_FROM: from })).toThrow(/MAIL_FROM/);
  });

  it.each([
    'Konfirm',
    'no-reply@localhost',
    'no-reply@example.com.',
    '<no-reply@example.com>',
    'Konfirm<no-reply@example.com>',
    'Konfirm <no-reply@example.com',
    'Konfirm no-reply@example.com',
    'a@example.com, b@example.com',
    'Konfirm <a@example.com> <b@example.com>',
    'Konfirm\r\nBcc: x@example.com <no-reply@example.com>',
    '"Konfirm <no-reply@example.com>"',
  ])('refuses the malformed value %p', (from) => {
    expect(() => assertMailFromValid({ ...provider, MAIL_FROM: from })).toThrow(/MAIL_FROM/);
  });

  it.each([undefined, 'staging'])('treats NODE_ENV %p as production', (nodeEnv) => {
    expect(() => assertMailFromValid({ MAIL_WEBHOOK_URL: provider.MAIL_WEBHOOK_URL, NODE_ENV: nodeEnv })).toThrow(
      /MAIL_FROM/,
    );
  });

  it('does not require MAIL_FROM without a provider, or in development', () => {
    expect(() => assertMailFromValid({ NODE_ENV: 'production' })).not.toThrow();
    expect(() => assertMailFromValid({ NODE_ENV: 'production', MAIL_WEBHOOK_TOKEN: 't', MAIL_FROM: 'junk' })).not.toThrow();
    expect(() => assertMailFromValid({ ...provider, NODE_ENV: 'development' })).not.toThrow();
  });
});

describe('mail sent through a configured provider', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const env = {
    NODE_ENV: 'production',
    MAIL_WEBHOOK_URL: 'https://api.resend.com/emails',
    MAIL_WEBHOOK_TOKEN: 'test-key',
    MAIL_FROM: ' Konfirm <no-reply@example.com> ',
  };
  const mail = { to: 'a@b.co', subject: 's', text: 't' };

  it('includes the trimmed MAIL_FROM as `from`', async () => {
    const fetchMock = jest.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await mailerFromEnv(env).send(mail);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(env.MAIL_WEBHOOK_URL);
    expect(JSON.parse(init.body)).toEqual({ from: 'Konfirm <no-reply@example.com>', ...mail });
  });

  it('rejects when the provider refuses the sender', async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response('{}', { status: 403 })) as unknown as typeof fetch;
    await expect(mailerFromEnv(env).send(mail)).rejects.toThrow('mail relay responded 403');
  });

  it('makes no request and drops the mail without a provider', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await mailerFromEnv({ NODE_ENV: 'production', MAIL_FROM: env.MAIL_FROM }).send(mail);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Subject "s" was dropped'));
    } finally {
      error.mockRestore();
    }
  });
});

describe('paymentConfirmedMail', () => {
  it('addresses the merchant and includes the amount/currency in subject and body', () => {
    const mail = paymentConfirmedMail({
      merchantEmail: 'merchant@example.com',
      amount: '10.00',
      currency: 'USDC',
      reference: 'ref-123',
    });
    expect(mail.to).toBe('merchant@example.com');
    expect(mail.subject).toContain('10.00');
    expect(mail.subject).toContain('USDC');
    expect(mail.text).toContain('ref-123');
  });
});

describe('paymentHeldMail', () => {
  it('includes the hold reason when provided', () => {
    const mail = paymentHeldMail({
      merchantEmail: 'merchant@example.com',
      amount: '5.00',
      currency: 'USDC',
      reference: 'ref-456',
      reason: 'compliance review',
    });
    expect(mail.text).toContain('compliance review');
    expect(mail.subject).toContain('held');
  });

  it('omits the reason line when reason is undefined', () => {
    const mail = paymentHeldMail({
      merchantEmail: 'merchant@example.com',
      amount: '5.00',
      currency: 'USDC',
      reference: 'ref-457',
    });
    expect(mail.text).not.toContain('Reason:');
  });
});

describe('referralEarnedMail', () => {
  it('includes the reward amount and referred merchant name when provided', () => {
    const mail = referralEarnedMail({
      merchantEmail: 'referrer@example.com',
      rewardAmount: '1.00',
      currency: 'USDC',
      referredMerchant: 'Acme Corp',
    });
    expect(mail.subject).toContain('1.00');
    expect(mail.text).toContain('Acme Corp');
  });

  it('omits the referred merchant line when not provided', () => {
    const mail = referralEarnedMail({
      merchantEmail: 'referrer@example.com',
      rewardAmount: '1.00',
      currency: 'USDC',
    });
    expect(mail.text).not.toContain('Referred merchant:');
  });
});
