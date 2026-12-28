import configs from '@app/configs'
import { PAYMENT_SUCCESS_URL, PAYMENT_CANCEL_URL } from '@app/modules/PaymentWeb/payment-web.routes'
import {
  Countries,
  Currency,
  type IArtistProfile,
  type IArtistProfileDoc,
  type IUser,
} from '@repo/db'
import Stripe from 'stripe'
import httpStatus from 'http-status'
import { AppError, createToken, verifyToken } from '@repo/shared'
import type { Request } from 'express'
import type { Types } from 'mongoose'
import { formatPhoneNumber } from './format-phone'
// ? Stripe configured:
export const stripe = new Stripe(configs.stripe.secretKey, {
  apiVersion: '2026-09-30.endive',
})

// ? Create a new account :
export const createStripeAccount = async (
  user: IUser,
  artistProfile: IArtistProfileDoc,
  metadata?: Record<string, unknown>
) => {
  return stripe.v2.core.accounts.create({
    contact_email: user.email,
    contact_phone: formatPhoneNumber(user.phone!)!,
    dashboard: 'express',
    identity: {
      country: Countries.AUSTRALIA,
      entity_type: 'individual',
      business_details: {
        registered_name: artistProfile.businessName,
        address: {
          country: Countries.AUSTRALIA,
          city: artistProfile.city,
          line1: artistProfile.businessAddress,
          postal_code: artistProfile.postalCode,
          state: artistProfile.state,
        },
        phone: formatPhoneNumber(user.phone!)!,
      },
    },
    display_name: artistProfile.businessName,

    defaults: {
      currency: Currency.AUD,
      responsibilities: {
        fees_collector: 'application',
        losses_collector: 'application',
      },
    },

    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: {
            stripe_transfers: { requested: true },
          },
        },
      },
      merchant: {
        capabilities: {
          card_payments: {
            requested: true,
          },
        },
      },
    },

    metadata: {
      ...(metadata && { ...metadata }),
      email: user.email,
      userId: user?._id?.toString(),
      artistProfileId: artistProfile?._id?.toString() || '',
      abn: artistProfile?.abn || '',
      isGstRegistered: artistProfile?.isGstRegistered ? 'true' : 'false',
    },
  })
}

// ? Regenerate ACCOUNT LINK:
// Separate key, so this token can never pass as a login token
const refreshLinkSecret = () => `${configs.jwt.accessToken.secret}:stripe-refresh`

/** Proves who may reopen onboarding: /accounts/refresh is opened by Stripe, without a login. */
export const createStripeRefreshToken = (account: string) =>
  createToken({ account } as any, refreshLinkSecret(), '24h')

export const readStripeRefreshToken = (token: string): string => {
  const { account } = verifyToken(token, refreshLinkSecret()) as unknown as { account?: string }
  if (!account) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid onboarding link.')
  }
  return account
}

export const regenerateConnectedAccountLink = async (account: string) => {
  const result = await stripe.accountLinks.create({
    account,
    refresh_url: `${configs.stripe.refresh_url}?token=${createStripeRefreshToken(account)}`,
    return_url: configs.stripe.return_url!,
    type: 'account_onboarding',
  })

  return result.url
}

// ? Retrieved the account:
export const retrievedStripeAccount = async (stripeAccountId: string) => {
  const result = await stripe.account.retrieve(stripeAccountId)

  return result
}

// ? Verify webhook:
export const verifyWebHookSignature = (secretKey: string, req: Request): Stripe.Event => {
  if (!secretKey) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Webhook secret is required!')
  }
  const signature = req.headers['stripe-signature'] as string

  const event = stripe.webhooks.constructEvent(req.body, signature, secretKey)

  return event
}

// ?? Create stripe customer:
export const createStripeCustomer = async ({
  name,
  email,
  phone,
}: {
  email: string
  name: string
  phone: string
}) => {
  const customer = await stripe.customers.create({
    name,
    email,
    phone,
  })

  return customer.id
}

// ?? Configure  Payment intent:
export const customerPaymentIntent = async (customerId: string) => {
  const result = await stripe.setupIntents.create({
    customer: customerId,
    automatic_payment_methods: { enabled: true },
    usage: 'off_session',
  })

  return result
}

// ?? Retrieve Payment Method Info:
export const retrievedPaymentMethodAndAttach = async (
  paymentMethodId: string,
  customerId: string
) => {
  const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId)

  if (!paymentMethod || !paymentMethod.card) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid payment method or not a card.')
  }

  // Attach to customer:
  await stripe.paymentMethods.attach(paymentMethod.id, {
    customer: customerId,
  })

  return paymentMethod
}

// ?? Configure Stripe check session :
export const stripeCheckoutSession = async ({
  name,
  unit_amount,
  expiresAt,
  metadata,
}: {
  name: string
  unit_amount: number
  expiresAt: number
  metadata: Stripe.MetadataParam
}) => {
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: 'aud',
          product_data: {
            name,
          },
          unit_amount,
        },
        quantity: 1,
      },
    ],
    expires_at: expiresAt,
    metadata,
    success_url: `${PAYMENT_SUCCESS_URL}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: PAYMENT_CANCEL_URL,
  })

  return session
}

export const stripeCheckoutSessionWithApplicationFee = async ({
  name,
  unit_amount,
  application_fee,
  metadata,
  destinationAccountId,
}: {
  name: string
  unit_amount: number
  application_fee: number
  metadata: Stripe.MetadataParam
  destinationAccountId: string
}) => {
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + 30 * 60
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: 'aud',
          product_data: {
            name,
          },
          unit_amount,
        },
        quantity: 1,
      },
    ],
    metadata,
    expires_at: expiresAtSeconds,
    payment_intent_data: {
      metadata,
      application_fee_amount: application_fee,
      transfer_data: {
        destination: destinationAccountId,
      },
    },
    success_url: `${PAYMENT_SUCCESS_URL}?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: PAYMENT_CANCEL_URL,
  })

  return session
}

// ?? Create Stripe Payout for connected accounts
export const createStripePayout = async (
  amount: number,
  currency: string,
  stripeAccountId: string,
  metadata: Stripe.MetadataParam,
  idempotencyKey: string
) => {
  return stripe.payouts.create(
    {
      amount: Math.round(amount * 100),
      currency,
      metadata,
    },
    {
      stripeAccount: stripeAccountId,
      idempotencyKey,
    }
  )
}

// ? Get or create Stripe Tax Rate for Australian GST:
export const getOrCreateStripeGstTaxRate = async (
  gstPercentage: number = 10
): Promise<Stripe.TaxRate> => {
  const taxRates = await stripe.taxRates.list({ active: true, limit: 100 })
  const existing = taxRates.data.find(
    (rate) =>
      rate.country === 'AU' &&
      rate.percentage === gstPercentage &&
      rate.display_name.toUpperCase() === 'GST'
  )

  if (existing) {
    return existing
  }

  const taxRate = await stripe.taxRates.create({
    display_name: 'GST',
    description: `Australian Goods and Services Tax (${gstPercentage}%)`,
    jurisdiction: 'AU',
    country: 'AU',
    percentage: gstPercentage,
    inclusive: false,
    active: true,
    metadata: {
      type: 'GST',
      country: 'AU',
      jurisdiction: 'AU',
      source: 'PlatformSettings',
    },
  })

  return taxRate
}
