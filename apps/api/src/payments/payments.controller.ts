/**
 * Payments Controller — REST endpoints for payment operations.
 *
 * Public:
 *   GET  /api/payments/gateways         — List available payment gateways
 *   GET  /api/payments/plans            — List active subscription plans
 *   GET  /api/payments/credit-packages  — List active credit packages
 *
 * Authenticated:
 *   GET  /api/payments/subscription — Current subscription status
 *   GET  /api/payments/invoices    — Stripe invoice history
 *   GET  /api/payments/transactions — Transaction history
 *   POST /api/payments/checkout/subscription — Create subscription checkout
 *   POST /api/payments/checkout/one-time     — Create one-time checkout
 *   POST /api/payments/checkout/credits      — Create credit package checkout
 *   POST /api/payments/portal                — Create customer portal session
 *   POST /api/payments/cancel                — Cancel subscription
 *   POST /api/payments/reactivate            — Reactivate cancelled subscription
 *   POST /api/readings/:id/unlock-section     — Unlock a specific section
 *   GET  /api/readings/:id/unlocked-sections  — Get unlocked sections for a reading
 */
import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Param,
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
  ApiBody,
  ApiParam,
} from '@nestjs/swagger';
import { IsString, IsIn, IsOptional } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { PaymentsService } from './payments.service';
import { StripeService } from './stripe.service';
import { SectionUnlockService } from './section-unlock.service';
import { CurrentUser, AuthPayload } from '../auth/current-user.decorator';
import { Public } from '../auth/public.decorator';
import { SafeRedirectUrl } from './safe-redirect-url.decorator';

// ============================================================
// DTOs — validated to prevent open redirect via successUrl/cancelUrl.
//
// M9: `@SafeRedirectUrl()` resolves the value against the canonical web origin
// and then checks the RESOLVED origin against the `WEB_ORIGINS` allowlist. It
// replaces a hardcoded regex that allowlisted `bazi-platform.com` — a domain we
// do not own — while rejecting our real one, and whose relative-path branch
// matched `//evil.com`. See `safe-redirect-url.ts` for the full reasoning.
// ============================================================

/**
 * Monthly only. An annual payment buys ONE month of credits, because credits are
 * granted per paid invoice, so annual must not be sold until monthly grants for
 * annual members exist (App Store plan, section 6; todo #28). The service has no
 * annual price path either; this only turns an old open page into a readable
 * refusal.
 */
const SELLABLE_BILLING_CYCLES = ['monthly'] as const;
const MONTHLY_ONLY = { message: '目前僅提供月繳方案，請重新整理頁面後再試' };

export class CreateSubscriptionCheckoutDto {
  @IsString()
  planSlug!: string;

  @IsIn(SELLABLE_BILLING_CYCLES, MONTHLY_ONLY)
  billingCycle!: 'monthly';

  @IsOptional()
  @IsString()
  promoCode?: string;

  @IsString()
  @SafeRedirectUrl()
  successUrl!: string;

  @IsString()
  @SafeRedirectUrl()
  cancelUrl!: string;
}

export class CreateOneTimeCheckoutDto {
  @IsString()
  serviceSlug!: string;

  @IsOptional()
  @IsString()
  promoCode?: string;

  @IsString()
  @SafeRedirectUrl()
  successUrl!: string;

  @IsString()
  @SafeRedirectUrl()
  cancelUrl!: string;
}

export class CreateCreditCheckoutDto {
  @IsString()
  packageSlug!: string;

  @IsString()
  @SafeRedirectUrl()
  successUrl!: string;

  @IsString()
  @SafeRedirectUrl()
  cancelUrl!: string;
}

export class UpgradeSubscriptionDto {
  // Allowlisted, not just `@IsString()`. `plan.findFirst` accepts ANY active
  // slug while `planSlugToTier` recognises only these three and answers 'FREE'
  // for anything else — so a 4th plan row would charge its real price in Stripe
  // and leave the buyer entitled to nothing. Two validations that disagree, with
  // the tier one failing to the cheapest answer. Keep this in sync with
  // `StripeService.knownPlanSlugToTier`.
  @IsIn(['basic', 'pro', 'master'])
  planSlug!: string;

  @IsIn(SELLABLE_BILLING_CYCLES, MONTHLY_ONLY)
  billingCycle!: 'monthly';
}

export class CreatePortalSessionDto {
  @IsString()
  @SafeRedirectUrl()
  returnUrl!: string;
}

class UnlockSectionDto {
  @IsString()
  sectionKey!: string;

  @IsIn(['credit', 'ad_reward'])
  method!: 'credit' | 'ad_reward';

  @IsIn(['bazi', 'zwds'])
  readingType!: 'bazi' | 'zwds';
}

// ============================================================
// Controller
// ============================================================

@ApiTags('Payments')
@Controller('api/payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly stripeService: StripeService,
    private readonly sectionUnlockService: SectionUnlockService,
  ) {}

  // ============ Public Endpoints ============

  @Public()
  @Get('gateways')
  @ApiOperation({ summary: 'List available payment gateways' })
  @ApiQuery({ name: 'region', required: false, example: 'taiwan' })
  async getGateways(@Query('region') region?: string) {
    return this.paymentsService.getAvailableGateways(region);
  }

  @Public()
  @Get('plans')
  @ApiOperation({ summary: 'List active subscription plans' })
  async getPlans() {
    return this.paymentsService.getActivePlans();
  }

  @Public()
  @Get('credit-packages')
  @ApiOperation({ summary: 'List active credit packages for purchase' })
  async getCreditPackages() {
    return this.paymentsService.getActiveCreditPackages();
  }

  // ============ Subscription Status ============

  @Get('subscription')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user subscription status' })
  async getSubscriptionStatus(@CurrentUser() auth: AuthPayload) {
    return this.paymentsService.getSubscriptionStatus(auth.userId);
  }

  // ============ Invoice History ============

  @Get('invoices')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get Stripe invoice history for current user' })
  @ApiQuery({ name: 'limit', required: false, example: 10 })
  async getInvoices(
    @CurrentUser() auth: AuthPayload,
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number,
  ) {
    return this.stripeService.getInvoices(auth.userId, limit);
  }

  // ============ Monthly Credits Status ============

  @Get('monthly-credits')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get monthly credits status for current user' })
  async getMonthlyCreditsStatus(@CurrentUser() auth: AuthPayload) {
    return this.paymentsService.getMonthlyCreditsStatus(auth.userId);
  }

  // ============ Transaction History ============

  @Get('transactions')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get transaction history' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  async getTransactionHistory(
    @CurrentUser() auth: AuthPayload,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.paymentsService.getTransactionHistory(auth.userId, page, limit);
  }

  // ============ Checkout Sessions ============

  @Post('checkout/subscription')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a Stripe checkout session for subscription' })
  @ApiBody({ type: CreateSubscriptionCheckoutDto })
  async createSubscriptionCheckout(
    @CurrentUser() auth: AuthPayload,
    @Body() dto: CreateSubscriptionCheckoutDto,
  ) {
    return this.stripeService.createSubscriptionCheckout({
      clerkUserId: auth.userId,
      planSlug: dto.planSlug,
      billingCycle: dto.billingCycle,
      promoCode: dto.promoCode,
      successUrl: dto.successUrl,
      cancelUrl: dto.cancelUrl,
    });
  }

  @Post('checkout/one-time')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a Stripe checkout session for one-time purchase' })
  @ApiBody({ type: CreateOneTimeCheckoutDto })
  async createOneTimeCheckout(
    @CurrentUser() auth: AuthPayload,
    @Body() dto: CreateOneTimeCheckoutDto,
  ) {
    return this.stripeService.createOneTimeCheckout({
      clerkUserId: auth.userId,
      serviceSlug: dto.serviceSlug,
      promoCode: dto.promoCode,
      successUrl: dto.successUrl,
      cancelUrl: dto.cancelUrl,
    });
  }

  @Post('checkout/credits')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a Stripe checkout session for credit package purchase' })
  @ApiBody({ type: CreateCreditCheckoutDto })
  async createCreditCheckout(
    @CurrentUser() auth: AuthPayload,
    @Body() dto: CreateCreditCheckoutDto,
  ) {
    return this.stripeService.createCreditPackageCheckout({
      clerkUserId: auth.userId,
      packageSlug: dto.packageSlug,
      successUrl: dto.successUrl,
      cancelUrl: dto.cancelUrl,
    });
  }

  // ============ Customer Portal ============

  @Post('portal')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a Stripe customer portal session' })
  @ApiBody({ type: CreatePortalSessionDto })
  async createPortalSession(
    @CurrentUser() auth: AuthPayload,
    @Body() dto: CreatePortalSessionDto,
  ) {
    return this.stripeService.createPortalSession(auth.userId, dto.returnUrl);
  }

  // ============ Subscription Management ============

  // Throttled for the same reason as `upgrade` below — and these two are the
  // SHARPER case, which the Phase 1 gate audit caught. They flip
  // `Subscription.status` directly, so they GUARANTEE the FREE↔tier change that
  // reaches `syncUserTier` -> `refundStrandedPaidOnTierChange` and its
  // `credits: { increment }`, whereas an upgrade between two paid tiers often
  // changes nothing. The original sweep gave `upgrade` the throttle and left its
  // two siblings on the global 100/min/IP.
  //
  // Each refund is idempotent per session, which bounds one cycle — nothing
  // bounded the number of cycles: cancel→reactivate→cancel recovers a credit per
  // partially-used chat extension, indefinitely.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('cancel')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancel active subscription (at period end)' })
  async cancelSubscription(@CurrentUser() auth: AuthPayload) {
    return this.stripeService.cancelSubscription(auth.userId);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('reactivate')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Reactivate a cancelled subscription' })
  async reactivateSubscription(@CurrentUser() auth: AuthPayload) {
    return this.stripeService.reactivateSubscription(auth.userId);
  }

  // Every call mutates a live Stripe subscription (and mints a new Price) BEFORE
  // it can fail, and the 402 this can return literally invites a retry
  // (「再試一次」). It also reaches `syncUserTier` -> `refundStrandedPaidOnTierChange`,
  // which INCREMENTS credits on a real tier change — a path that previously
  // required a webhook and is now user-triggerable. The global 100/min/IP is far
  // too loose for that; comparable-cost routes use 5/min (bazi) and 5/hour (chat).
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('upgrade')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Upgrade or change subscription plan' })
  @ApiBody({ type: UpgradeSubscriptionDto })
  async upgradeSubscription(
    @CurrentUser() auth: AuthPayload,
    @Body() dto: UpgradeSubscriptionDto,
  ) {
    return this.stripeService.upgradeSubscription(auth.userId, dto.planSlug, dto.billingCycle);
  }

  // ============ Section Unlock ============

  @Post('readings/:id/unlock-section')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Unlock a specific section of a reading' })
  @ApiParam({ name: 'id', description: 'Reading ID' })
  @ApiBody({ type: UnlockSectionDto })
  async unlockSection(
    @CurrentUser() auth: AuthPayload,
    @Param('id') readingId: string,
    @Body() dto: UnlockSectionDto,
  ) {
    return this.sectionUnlockService.unlockSection(
      auth.userId,
      readingId,
      dto.readingType,
      dto.sectionKey,
      dto.method,
    );
  }

  @Get('readings/:id/unlocked-sections')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get unlocked sections for a reading' })
  @ApiParam({ name: 'id', description: 'Reading ID' })
  @ApiQuery({ name: 'readingType', required: false, example: 'bazi' })
  async getUnlockedSections(
    @CurrentUser() auth: AuthPayload,
    @Param('id') readingId: string,
  ) {
    return this.sectionUnlockService.getUnlockedSections(
      auth.userId,
      readingId,
    );
  }
}
