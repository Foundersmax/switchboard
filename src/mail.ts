// Transactional email through Resend's HTTP API. Without a key, mail is logged (dev only).

export interface Mail { to: string; subject: string; text: string }
export type Mailer = (mail: Mail) => Promise<void>;

export function mailer(env: Record<string, string | undefined>): Mailer {
  const key = env.RESEND_API_KEY, from = env.EMAIL_FROM;
  if (!key || !from) {
    return async (m) => {
      if (env.NODE_ENV === 'production') throw new Error('Email is not configured: set RESEND_API_KEY and EMAIL_FROM.');
      console.log(`[mail] to ${m.to}: ${m.subject}\n${m.text}`);
    };
  }
  return async (m) => {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text }),
    });
    if (!res.ok) throw new Error(`Resend: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
  };
}
