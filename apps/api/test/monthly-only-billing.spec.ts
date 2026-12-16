/**
 * Annual memberships are not sold (App Store plan O8, todo #28).
 *
 * Credits are granted per PAID INVOICE, so a year's payment buys one month of
 * credits. These run the real `ValidationPipe` over the real DTOs: the controller
 * spec calls the methods directly and would not notice the DTO accepting 'annual'.
 * The service half — no annual price exists, and an existing annual subscription
 * is never switched — is in stripe-service.spec.ts and subscription-upgrade.spec.ts.
 */
import { ValidationPipe, type BadRequestException } from '@nestjs/common';
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from '../src/common/validation-pipe-options';
import { CreateSubscriptionCheckoutDto, UpgradeSubscriptionDto } from '../src/payments/payments.controller';

const pipe = new ValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS);

const CASES = [
  {
    name: 'checkout',
    metatype: CreateSubscriptionCheckoutDto,
    // Relative URLs resolve against our own origin, so only the cycle can fail.
    body: { planSlug: 'pro', successUrl: '/?subscription=success', cancelUrl: '/pricing?cancelled=true' },
  },
  { name: 'change plan', metatype: UpgradeSubscriptionDto, body: { planSlug: 'pro' } },
];

describe.each(CASES)('$name accepts monthly billing only', ({ metatype, body }) => {
  const run = (billingCycle: unknown) =>
    pipe.transform({ ...body, billingCycle }, { type: 'body', metatype });

  it('accepts monthly', async () => {
    await expect(run('monthly')).resolves.toMatchObject({ planSlug: 'pro', billingCycle: 'monthly' });
  });

  it('refuses annual with the one message the page shows as-is', async () => {
    const err = (await run('annual').catch((e: unknown) => e)) as BadRequestException;
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ message: ['目前僅提供月繳方案，請重新整理頁面後再試'] });
  });

  it.each(['yearly', 'ANNUAL', '', undefined, ['annual']])('refuses %p', async (value) => {
    await expect(run(value)).rejects.toMatchObject({ status: 400 });
  });
});
