const nodemailer = require('nodemailer');
const { formatIst } = require('../sos/sosLate');

/** Email to emergency contacts, when SMTP_HOST is set (the same settings as password reset). Free with Gmail. */
const configured = () => Boolean(process.env.SMTP_HOST);

async function send(to, { name, phone, body }) {
  const port = Number(process.env.SMTP_PORT) || 587;
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  const where = body.lat !== undefined && body.lat !== null
    ? `Location: https://maps.google.com/?q=${body.lat},${body.lng}${body.acc ? ` (within about ${Math.round(body.acc)} m)` : ''}`
    : 'Location unavailable.';
  await transport.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject: `SafeTours SOS: ${name} needs help`,
    text: `${name}${phone ? ` (${phone})` : ''} raised an SOS at ${formatIst(new Date(body.at))}.\nTheir phone had no connection, so it was passed on by Bluetooth.\n${where}\n${body.note ? `Note: ${body.note}\n` : ''}`,
  });
}

module.exports = { configured, send };
