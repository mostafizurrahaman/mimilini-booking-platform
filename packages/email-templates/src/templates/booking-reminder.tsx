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

export interface BookingReminderEmailProps {
  customerName: string
  professionalName: string
  bookingNumber: string
  bookingDate: string
  startTime: string
  endTime: string
  location?: string
  companyName?: string
  companyLogo?: string
  accentColor?: string
}

export const BookingReminderEmail: React.FC<BookingReminderEmailProps> = ({
  customerName,
  professionalName,
  bookingNumber,
  bookingDate,
  startTime,
  endTime,
  location,
  companyName = 'Stunner Alert',
  companyLogo,
  accentColor = '#111827',
}) => {
  return (
    <Html>
      <Head />
      <Preview>
        Reminder: Upcoming booking #{bookingNumber} on {bookingDate} at {startTime}
      </Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          {companyLogo && (
            <Section style={{ textAlign: 'center', marginBottom: '20px' }}>
              <Img src={companyLogo} alt={companyName} width="120" height="auto" />
            </Section>
          )}

          <Heading style={{ ...headingStyle, color: accentColor }}>
            Upcoming Booking Reminder
          </Heading>

          <Text style={textStyle}>Hi {customerName},</Text>
          <Text style={textStyle}>
            This is a friendly reminder about your upcoming appointment{' '}
            <strong>#{bookingNumber}</strong> with <strong>{professionalName}</strong>.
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

          <Text style={{ ...textStyle, marginTop: '16px' }}>
            Please ensure you are ready at the scheduled time. If you need to make any changes,
            please check our cancellation policy in the app.
          </Text>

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
