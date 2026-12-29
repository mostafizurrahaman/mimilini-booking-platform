import * as React from 'react'
import {
  Body,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Img,
  Preview,
  Section,
  Text,
} from '@react-email/components'

export interface ProfessionalSummaryInvoiceEmailProps {
  professionalName: string
  customerName: string
  bookingNumber: string
  bookingDate: string
  services: Array<{ name: string; price: number }>
  grossAmount: number
  platformFee: number
  platformFeeGst: number
  stripeFee: number
  promoDiscount?: number
  netPayout: number
  invoiceUrl?: string | null
  companyName?: string
  companyLogo?: string
  accentColor?: string
}

export const ProfessionalSummaryInvoiceEmail: React.FC<
  ProfessionalSummaryInvoiceEmailProps
> = ({
  professionalName,
  customerName,
  bookingNumber,
  bookingDate,
  services,
  grossAmount,
  platformFee,
  platformFeeGst,
  stripeFee,
  promoDiscount = 0,
  netPayout,
  invoiceUrl,
  companyName = 'Stunner Alert',
  companyLogo,
  accentColor = '#111827',
}) => {
  return (
    <Html>
      <Head />
      <Preview>
        Booking #{bookingNumber} Summary & Invoice — Net Payout ${netPayout.toFixed(2)} AUD
      </Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          {companyLogo && (
            <Section style={{ textAlign: 'center', marginBottom: '20px' }}>
              <Img src={companyLogo} alt={companyName} width="120" height="auto" />
            </Section>
          )}

          <Heading style={{ ...headingStyle, color: accentColor }}>
            Booking Summary & Invoice
          </Heading>

          <Text style={textStyle}>Hi {professionalName},</Text>
          <Text style={textStyle}>
            Here is the summary and payout breakdown for completed booking{' '}
            <strong>#{bookingNumber}</strong> with <strong>{customerName}</strong> on{' '}
            <strong>{bookingDate}</strong>.
          </Text>

          {services.length > 0 && (
            <Section style={cardStyle}>
              <Text style={{ ...rowStyle, fontWeight: 'bold', marginBottom: '8px' }}>
                Services Completed
              </Text>
              {services.map((svc, idx) => (
                <Text key={idx} style={rowStyle}>
                  • {svc.name} — ${svc.price.toFixed(2)} AUD
                </Text>
              ))}
            </Section>
          )}

          <Section style={cardStyle}>
            <Text style={rowStyle}>
              <strong>Gross Booking Amount:</strong> ${grossAmount.toFixed(2)} AUD
            </Text>
            <Text style={rowStyle}>
              <strong>Platform Commission:</strong> -${platformFee.toFixed(2)} AUD
            </Text>
            <Text style={rowStyle}>
              <strong>Commission GST:</strong> -${platformFeeGst.toFixed(2)} AUD
            </Text>
            <Text style={rowStyle}>
              <strong>Stripe Processing Fee:</strong> -${stripeFee.toFixed(2)} AUD
            </Text>
            {promoDiscount > 0 && (
              <Text style={rowStyle}>
                <strong>Your Promo Code Discount:</strong> -${promoDiscount.toFixed(2)} AUD
              </Text>
            )}
            <Hr style={{ borderColor: '#e5e7eb', margin: '10px 0' }} />
            <Text style={{ ...rowStyle, fontSize: '16px', fontWeight: '700' }}>
              Net Payout: ${netPayout.toFixed(2)} AUD
            </Text>
          </Section>

          {invoiceUrl && (
            <Text style={{ ...textStyle, marginTop: '16px' }}>
              View your official invoice:{' '}
              <a href={invoiceUrl} style={{ color: accentColor }}>
                Download Invoice
              </a>
            </Text>
          )}

          <Hr style={hrStyle} />
          <Text style={footerStyle}>
            © {new Date().getFullYear()} {companyName}. All rights reserved.
          </Text>
        </Container>
      </Body>
    </Html>
  )
}

const bodyStyle = {
  backgroundColor: '#f6f9fc',
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  padding: '20px 0',
}

const containerStyle = {
  backgroundColor: '#ffffff',
  borderRadius: '8px',
  padding: '32px',
  maxWidth: '560px',
  margin: '0 auto',
}

const headingStyle = {
  fontSize: '22px',
  fontWeight: '700',
  marginBottom: '16px',
}

const textStyle = {
  fontSize: '15px',
  lineHeight: '22px',
  color: '#374151',
}

const cardStyle = {
  backgroundColor: '#f9fafb',
  borderRadius: '6px',
  padding: '14px 18px',
  marginTop: '14px',
  border: '1px solid #e5e7eb',
}

const rowStyle = {
  fontSize: '14px',
  lineHeight: '20px',
  color: '#1f2937',
  margin: '4px 0',
}

const hrStyle = {
  borderColor: '#e5e7eb',
  margin: '24px 0 16px',
}

const footerStyle = {
  fontSize: '12px',
  color: '#9ca3af',
  textAlign: 'center' as const,
}
