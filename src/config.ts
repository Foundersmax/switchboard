// Startup checks: in production, refuse to run half-configured rather than fail quietly later.
import { PROVIDER_KEYS } from './providers/index.ts';

export interface ConfigReport { errors: string[]; warnings: string[] }

export function checkConfig(env: NodeJS.ProcessEnv): ConfigReport {
  const errors: string[] = [], warnings: string[] = [];
  if (env.NODE_ENV !== 'production') return { errors, warnings };
  const set = (k: string) => !!env[k]?.trim();

  if (!PROVIDER_KEYS.some(set)) errors.push(`No model provider key is set (one of ${PROVIDER_KEYS.join(', ')}).`);
  if (env.DEMO_MODE !== '0') errors.push('DEMO_MODE must be 0 in production, or users get fake demo replies.');
  if (!set('PUBLIC_URL')) errors.push('PUBLIC_URL is not set: share, reset and verification links would point at localhost.');
  else if (!/^https:\/\//.test(env.PUBLIC_URL!)) errors.push('PUBLIC_URL must start with https:// (sign-in cookies are Secure in production).');
  if (!set('RESEND_API_KEY') || !set('EMAIL_FROM')) errors.push('RESEND_API_KEY and EMAIL_FROM are required: without them no verification or password reset email goes out.');

  const stripe = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_PRO', 'STRIPE_PRICE_MAX'];
  const missing = stripe.filter((k) => !set(k));
  if (missing.length === stripe.length) warnings.push('Stripe is not configured: upgrades will fail with "Billing is not configured".');
  else if (missing.length) errors.push(`Stripe is half configured; also set ${missing.join(', ')}.`);
  else if (/^sk_test_/.test(env.STRIPE_SECRET_KEY!)) warnings.push('STRIPE_SECRET_KEY is a test key: payments are not real.');

  if (!set('ADMIN_EMAILS')) warnings.push('ADMIN_EMAILS is not set: nobody can open /admin.');
  if (env.TRUST_PROXY !== '1') warnings.push('TRUST_PROXY is not 1: behind a load balancer every visitor shares one rate limit. Set it if you have one.');
  return { errors, warnings };
}
