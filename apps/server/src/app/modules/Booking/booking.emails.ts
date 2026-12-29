import { ArtistServices, Booking, User, type IBookingDoc } from '@repo/db'
import { sendEmail } from '@repo/email-sender'
import {
  BookingConfirmationEmail,
  BookingReminderEmail,
  ProfessionalSummaryInvoiceEmail,
  renderEmail,
} from '@repo/email-templates'
import configs from '@app/configs'
import { artistFundedDiscount } from './booking.utils'
import { logger } from '@app/libs/logger'
import moment from 'moment-timezone'

interface EmailParticipant {
  name: string
  email: string
}

interface BookingEmailContext {
  customer: EmailParticipant
  artist: EmailParticipant
  bookingNumber: string
  bookingDate: string
  startTime: string
  endTime: string
  location?: string
  services: Array<{ name: string; price: number }>
}

const resolveUser = async (ref: any, fallbackName: string): Promise<EmailParticipant | null> => {
  if (!ref) return null
  if (typeof ref === 'object' && ref.email) {
    return { name: ref.name || fallbackName, email: ref.email }
  }
  const user = await User.findById(ref).select('name email').lean()
  if (!user?.email) return null
  return { name: user.name || fallbackName, email: user.email }
}

const resolveServices = async (booking: IBookingDoc): Promise<Array<{ name: string; price: number }>> => {
  const rawIds =
    Array.isArray(booking.services) && booking.services.length > 0
      ? booking.services
      : booking.service
        ? [booking.service]
        : []

  if (rawIds.length === 0) return []

  const populated = rawIds.filter((item: any) => typeof item === 'object' && (item.name || item.title))
  if (populated.length === rawIds.length) {
    return populated.map((item: any) => ({
      name: item.name || item.title || 'Beauty Service',
      price: Number(item.price || 0),
    }))
  }

  const docs = await ArtistServices.find({ _id: { $in: rawIds } })
    .select('name title price')
    .lean()

  return docs.map((doc: any) => ({
    name: doc.name || doc.title || 'Beauty Service',
    price: Number(doc.price || 0),
  }))
}

const loadBookingEmailContext = async (
  booking: IBookingDoc
): Promise<BookingEmailContext | null> => {
  const [customer, artist, services] = await Promise.all([
    resolveUser(booking.customer, 'Valued Customer'),
    resolveUser(booking.artist, 'Beauty Professional'),
    resolveServices(booking),
  ])

  if (!customer || !artist) {
    return null
  }

  const locationParts = [
    booking.serviceLocationSnapshot?.address,
    booking.serviceLocationSnapshot?.suburb,
    booking.serviceLocationSnapshot?.state,
  ].filter(Boolean)

  return {
    customer,
    artist,
    bookingNumber: booking.bookingNumber,
    bookingDate: moment(booking.bookingDate).format('ddd, DD MMM YYYY'),
    startTime: booking.startTime,
    endTime: booking.endTime,
    location: locationParts.length > 0 ? locationParts.join(', ') : undefined,
    services,
  }
}

export const sendBookingConfirmationEmail = async (booking: IBookingDoc): Promise<void> => {
  try {
    const ctx = await loadBookingEmailContext(booking)
    if (!ctx) return

    const balance = Number(booking.balancePayment?.amount || 0)
    const balancePaid = booking.balancePayment?.status === 'captured'

    const rendered = await renderEmail(
      BookingConfirmationEmail({
        customerName: ctx.customer.name,
        professionalName: ctx.artist.name,
        bookingNumber: ctx.bookingNumber,
        bookingDate: ctx.bookingDate,
        startTime: ctx.startTime,
        endTime: ctx.endTime,
        location: ctx.location,
        services: ctx.services,
        totalAmount: Number(booking.totalBookingPrice || 0),
        // A quote accepted late is charged in full at once
        initialPaid: Number(booking.initialPayment?.amount || 0) + (balancePaid ? balance : 0),
        balanceDue: balancePaid ? 0 : balance,
        companyName: configs.site.name,
        companyLogo: configs.site.logo,
        accentColor: configs.site.primaryColor,
      })
    )

    await sendEmail({
      to: ctx.customer.email,
      subject: `Booking Confirmed #${ctx.bookingNumber} — ${configs.site.name}`,
      html: rendered.html,
      text: rendered.text,
    })
  } catch (err) {
    logger.warn(`[Booking Email] Failed to send confirmation email for #${booking.bookingNumber}:`, err)
  }
}

export const sendBookingReminderEmail = async (booking: IBookingDoc): Promise<boolean> => {
  try {
    const ctx = await loadBookingEmailContext(booking)
    if (!ctx) return false

    const rendered = await renderEmail(
      BookingReminderEmail({
        customerName: ctx.customer.name,
        professionalName: ctx.artist.name,
        bookingNumber: ctx.bookingNumber,
        bookingDate: ctx.bookingDate,
        startTime: ctx.startTime,
        endTime: ctx.endTime,
        location: ctx.location,
        companyName: configs.site.name,
        companyLogo: configs.site.logo,
        accentColor: configs.site.primaryColor,
      })
    )

    await sendEmail({
      to: ctx.customer.email,
      subject: `Reminder: Upcoming Booking #${ctx.bookingNumber} — ${configs.site.name}`,
      html: rendered.html,
      text: rendered.text,
    })

    await Booking.updateOne({ _id: booking._id }, { $set: { isReminderSent: true } })
    return true
  } catch (err) {
    logger.warn(`[Booking Email] Failed to send reminder email for #${booking.bookingNumber}:`, err)
    return false
  }
}

export const sendProfessionalSummaryEmail = async (booking: IBookingDoc): Promise<void> => {
  try {
    const ctx = await loadBookingEmailContext(booking)
    if (!ctx) return

    const rendered = await renderEmail(
      ProfessionalSummaryInvoiceEmail({
        professionalName: ctx.artist.name,
        customerName: ctx.customer.name,
        bookingNumber: ctx.bookingNumber,
        bookingDate: ctx.bookingDate,
        services: ctx.services,
        grossAmount: Number(booking.grossAmount || booking.totalBookingPrice || 0),
        platformFee: Number(booking.platformCommissionAmount || 0),
        platformFeeGst: Number(booking.platformCommissionGst || 0),
        stripeFee: Number(booking.stripeBalanceFee || 0),
        promoDiscount: artistFundedDiscount(booking),
        netPayout: Number(booking.artistNetPayout || 0),
        invoiceUrl: booking.artistStripeInvoiceUrl || booking.artistCustomPdf || null,
        companyName: configs.site.name,
        companyLogo: configs.site.logo,
        accentColor: configs.site.primaryColor,
      })
    )

    await sendEmail({
      to: ctx.artist.email,
      subject: `Booking Summary & Invoice #${ctx.bookingNumber} — ${configs.site.name}`,
      html: rendered.html,
      text: rendered.text,
    })
  } catch (err) {
    logger.warn(
      `[Booking Email] Failed to send professional summary email for #${booking.bookingNumber}:`,
      err
    )
  }
}
