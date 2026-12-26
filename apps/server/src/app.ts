import '@app/libs/timezone'
import express, { type Request, type Response } from 'express'
import cors from 'cors'
import morgan from 'morgan'
import configs from './app/configs'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import cookieParser from 'cookie-parser'
import { notFound } from './app/middlewares/not-found'
import globalErrorHandler from './app/middlewares/global-error-handler'
import { allRoutes } from '@app/routes'
import { logger } from '@app/libs/logger'
import dns from 'node:dns'
import { stripeController } from '@app/modules/stripe/stripe.controllers'
import { paymentWebRoutes } from '@app/modules/PaymentWeb/payment-web.routes'

dns.setServers(['1.1.1.1'])

const app: express.Application = express()

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 munite
  max: 500, // limit each IP to 100 requests per windowMs
  message: 'Too many accounts created from this IP, please try again after a minute',
})

const stream = {
  write: (message: string) => logger.http(message),
}

// application level middlewars:
app.use(
  morgan(':method :url :status :res[content-length] - :response-time ms', {
    stream,
  })
)

app.use(helmet())

// app.use(
//   '/api/v1/stripe/webhook',
//   express.raw({ type: 'application/json' }),
//   stripeController.handleStripeWebhookForLocal
// )

app.use(
  '/api/v1/stripe/platform/webhook',
  express.raw({ type: 'application/json' }),
  stripeController.handleStripeWebhookForPlatform
)

app.use(
  '/api/v1/stripe/connected-account/webhook',
  express.raw({ type: 'application/json' }),
  stripeController.handleStripeWebhookForConnectedAccount
)

app.use(express.json())
app.use(cookieParser())
app.use(
  cors({
    origin: configs.corsOrigins?.split(','), // split all the origins
    credentials: true,
  })
)
app.use(limiter)

// root endpoint:
app.get('/', (req: Request, res: Response) => {
  res.json({
    message: `Your server is running now`,
  })
})

// payment redirect pages:
app.use('/payment', paymentWebRoutes)

// other api endpoints with versions :
app.use('/api/v1', allRoutes)

// not found middleware:
app.use(notFound)

// global error handler
app.use(globalErrorHandler)

export default app
