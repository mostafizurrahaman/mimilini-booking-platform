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

export interface BookingConfirmationEmailProps {
  customerName: string
  professionalName: string
  bookingNumber: string
  bookingDate: string
  startTime: string
  endTime: string
  location?: string
  services: Array<{ name: string; price: number }>
  totalAmount: number
  initialPaid: number
  balanceDue: number
  companyName?: string
  companyLogo?: string
  accentColor?: string
}

export const BookingConfirmationEmail: React.FC<BookingConfirmationEmailProps> = ({
  customerName,
  professionalName,
  bookingNumber,
  bookingDate,
  startTime,
  endTime,
  location,
  services,
  totalAmount,
  initialPaid,
  balanceDue,
  companyName = 'Stunner Alert',
  companyLogo,
  accentColor = '#111827',
}) => {
  return (
    <Html>
      <Head />
      <Preview>
        Booking #{bookingNumber} confirmed for {bookingDate} at {startTime}
      </Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          {companyLogo && (
            <Section style={{ textAlign: 'center', marginBottom: '20px' }}>
              <Img src={companyLogo} alt={companyName} width="120" height="auto" />
            </Section>
          )}

          <Heading style={{ ...headingStyle, color: accentColor }}>Booking Confirmed</Heading>

          <Text style={textStyle}>Hi {customerName},</Text>
          <Text style={textStyle}>
            Your booking <strong>#{bookingNumber}</strong> with{' '}
            <strong>{professionalName}</strong> has been confirmed!
          </Text>

          <Section style={cardStyle}>
            <Text style={rowStyle}>
              <strong>Date:</strong> {bookingDate}
            </Text>
            <Text style={rowStyle}>
              <strong>Time:</strong> {startTime} – {endTime}
            </Text>
            {location && (
              <Text style={rowStyle}>
                <strong>Location:</strong> {location}
              </Text>
            )}
          </Section>

          {services.length > 0 && (
            <Section style={cardStyle}>
              <Text style={{ ...rowStyle, fontWeight: 'bold', marginBottom: '8px' }}>
                Services Booked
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
              <strong>Total Booking Price:</strong> ${totalAmount.toFixed(2)} AUD
            </Text>
            <Text style={rowStyle}>
              <strong>Deposit Paid:</strong> ${initialPaid.toFixed(2)} AUD
            </Text>
            <Text style={rowStyle}>
              <strong>Remaining Balance Due:</strong> ${balanceDue.toFixed(2)} AUD
            </Text>
          </Section>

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
