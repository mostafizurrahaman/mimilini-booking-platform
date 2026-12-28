// Set before configs loads: dotenv does not overwrite variables that already exist.
process.env.DATABASE_URL = 'mongodb://127.0.0.1:1/no-database'
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_not_a_real_key'
process.env.AWS_ACCESS_KEY_ID = 'fake'
process.env.AWS_SECRET_ACCESS_KEY = 'fake'
process.env.NODE_APP_PASSWORD = 'fake'
process.env.FIREBASE_PROJECT_ID = ''
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = ''
process.env.FIREBASE_SERVICE_ACCOUNT_KEY_PATH = ''
