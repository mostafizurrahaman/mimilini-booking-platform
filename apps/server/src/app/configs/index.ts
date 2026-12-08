import dotenv from 'dotenv'
import path from 'path'
import { z } from 'zod'

// 1. Load the correct .env file
const nodeEnv = process.env.NODE_ENV || 'development'
dotenv.config({
  path: path.join(process.cwd(), `.env.${nodeEnv}`),
})

// 2. Define the Schema (The Validator)
const envSchema = z.object({
  NODE_ENV: z.enum(['production', 'development', 'local']).default('development'),
  PORT: z.string().transform(Number).default(5000),
  CORS_ORIGINS: z.string().default('*'),
  DATABASE_URL: z.string().url('Invalid Database URL'),
  PASSWORD_SOLT_ROUND: z.string().transform(Number).default(12),

  // Site Config
  SITE_NAME: z.string(),
  SITE_LOGO: z.string().url().optional(),
  SITE_PRIMARY_COLOR: z.string().default('#000000'),
  SITE_GST_FEE: z.string().transform(Number).default(0),
  SITE_FEE: z.string().transform(Number).default(0),

  // Node Mailer
  NODE_APP_PASSWORD: z.string(),
  NODE_APP_EMAIL: z.string(),
  NODE_EAMIL_HOST: z.string(),
  NODE_EMAIL_PORT: z.string().transform((val) => Number(val)),

  // Stripe
  STRIPE_SECRET_KEY: z.string(),
  STRIPE_PUBLISHABLE_KEY: z.string(),
  STRIPE_WEBHOOK_KEY_PLATFORM: z.string(),
  STRIPE_WEBHOOK_KEY_CONNECTED_ACCOUNT: z.string(),
  STRIPE_LOCAL_WEBHOOK_KEY: z.string(),
  STRIPE_SUCCESS_URL: z.string().url(),
  STRIPE_CANCEL_URL: z.string().url(),
  STRIPE_REFRESH_URL: z.string().url(),
  STRIPE_RETURN_URL: z.string().url(),
  STRIPE_FIXED_FEE: z.string().transform(Number),
  STRIPE_FEE: z.string().transform(Number),

  // JWT
  ACCESS_TOKEN_SECRET: z.string().min(10),
  ACCESS_TOKEN_EXPIRES: z.string().default('15m'),
  REFRESH_TOKEN_SECRET: z.string().min(10),
  REFRESH_TOKEN_EXPIRES: z.string().default('1d'),
  REFRESH_TOKEN_EXPIRES_REMEMBER_ME: z.string().default('365d'),
  RESET_TOKEN_SECRET: z.string().min(10),
  RESET_TOKEN_EXPIRES: z.string(),

  // AWS
  AWS_ACCESS_KEY_ID: z.string(),
  AWS_SECRET_ACCESS_KEY: z.string(),
  AWS_REGION: z.string(),
  AWS_S3_BUCKET_NAME: z.string(),

  // Admin & OTP
  SUPER_ADMIN_PASSWORD: z.string(),
  SUPER_ADMIN_EMAIL: z.string().email(),
  SUPER_ADMIN_PHONE: z.string(),
  OTP_EXPIRES_IN: z.string().transform(Number).default(5),
  OTP_COOLDOWN_SECONDS: z.string().transform(Number).default(60),
  OTP_DIGITS: z.string().transform(Number).default(6),

  // Google Sheets (Waitlist)
  GOOGLE_SERVICE_ACCOUNT_EMAIL: z
    .string()
    .default('stunneralert@stunner-alert.iam.gserviceaccount.com'),
  GOOGLE_PRIVATE_KEY: z.string().optional(),
  GOOGLE_SHEET_ID: z.string().default('15wdGSXcReglZ912QdfhwBR-n5SSl1cnukPhMyMolLRw'),
  GOOGLE_SHEET_NAME: z.string().optional(),
  GOOGLE_SERVICE_ACCOUNT_KEY_PATH: z.string().optional(),

  // Firebase Cloud Messaging (FCM)
  FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_KEY_PATH: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_BASE64: z.string().optional(),
})

// 3. Validate process.env
const parsedEnv = envSchema.safeParse(process.env)

if (!parsedEnv.success) {
  console.error('❌ Invalid Environment Variables:')
  console.error(JSON.stringify(parsedEnv.error.format(), null, 2))
  process.exit(1) // Stop the app immediately if variables are wrong
}

const env = parsedEnv.data

// 4. Export the Structured Object
const configs = {
  nodeEnv: env.NODE_ENV,
  port: env.PORT,
  corsOrigins: env.CORS_ORIGINS,
  databaseUrl: env.DATABASE_URL,
  passwordSoltRound: env.PASSWORD_SOLT_ROUND,

  site: {
    name: env.SITE_NAME,
    logo: env.SITE_LOGO,
    primaryColor: env.SITE_PRIMARY_COLOR,
    secondaryColor: env.SITE_PRIMARY_COLOR,
    accentColor: env.SITE_PRIMARY_COLOR,
    siteGstFee: env.SITE_GST_FEE,
    siteFee: env.SITE_FEE,
  },

  nodeMailer: {
    password: env.NODE_APP_PASSWORD,
    email: env.NODE_APP_EMAIL,
    port: env.NODE_EMAIL_PORT,
    host: env.NODE_EAMIL_HOST,
  },

  stripe: {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookPlatformKey: env.STRIPE_WEBHOOK_KEY_PLATFORM,
    webhookConnectedAccountKey: env.STRIPE_WEBHOOK_KEY_CONNECTED_ACCOUNT,
    publishableKey: env.STRIPE_PUBLISHABLE_KEY,
    webhookKey: env.STRIPE_LOCAL_WEBHOOK_KEY,
    successUrl: env.STRIPE_SUCCESS_URL,
    cancelUrl: env.STRIPE_CANCEL_URL,
    refresh_url: env.STRIPE_REFRESH_URL,
    return_url: env.STRIPE_RETURN_URL,
    fixedFee: env.STRIPE_FIXED_FEE,
    percentage: env.STRIPE_FEE,
  },

  jwt: {
    accessToken: {
      secret: env.ACCESS_TOKEN_SECRET,
      expiresIn: env.ACCESS_TOKEN_EXPIRES,
    },
    refreshToken: {
      secret: env.REFRESH_TOKEN_SECRET,
      expiresIn: env.REFRESH_TOKEN_EXPIRES,
      rememberMeExpiresIn: env.REFRESH_TOKEN_EXPIRES_REMEMBER_ME,
    },
    resetToken: {
      secret: env.RESET_TOKEN_SECRET,
      expiresIn: env.RESET_TOKEN_EXPIRES,
    },
  },

  awsConfig: {
    accessKeyID: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    region: env.AWS_REGION,
    bucketName: env.AWS_S3_BUCKET_NAME,
  },

  superAdmin: {
    password: env.SUPER_ADMIN_PASSWORD,
    email: env.SUPER_ADMIN_EMAIL,
    phone: env.SUPER_ADMIN_PHONE!,
  },

  otpSettings: {
    expiresIn: env.OTP_EXPIRES_IN,
    cooldownSeconds: env.OTP_COOLDOWN_SECONDS,
    digits: env.OTP_DIGITS,
  },

  googleSheets: {
    serviceAccountEmail: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    privateKey: env.GOOGLE_PRIVATE_KEY,
    sheetId: env.GOOGLE_SHEET_ID,
    sheetName: env.GOOGLE_SHEET_NAME,
    keyPath: env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH,
  },

  firebase: {
    projectId: env.FIREBASE_PROJECT_ID,
    clientEmail: env.FIREBASE_CLIENT_EMAIL,
    privateKey: env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    serviceAccountKeyPath: env.FIREBASE_SERVICE_ACCOUNT_KEY_PATH,
    serviceAccountBase64: env.FIREBASE_SERVICE_ACCOUNT_BASE64,
  },
} as const

export default configs

// Automatically infer the type for use elsewhere if needed
export type TConfigs = typeof configs
