import type { SendEmailParams } from '../types/email-sender'
import { transporter } from './create-transporter'

export const sendEmail = async (params: SendEmailParams) => {
  const fromEmail = process.env.NODE_APP_EMAIL || 'notifications@stunneralert.com.au'
  return transporter.sendMail({
    from: fromEmail,
    to: params.to,
    subject: params.subject,
    html: params.html,
    text: params.text,
  })
}
