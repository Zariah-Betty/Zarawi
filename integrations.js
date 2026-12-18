// Real gateways: Safaricom Daraja (M-Pesa), Africa's Talking (SMS), Brevo (email). Keys come from .env
try { process.loadEnvFile(require('path').join(__dirname, '.env')); } catch {}
const env = process.env;
const ready = {
  sms: () => !!(env.AT_USERNAME && env.AT_API_KEY),
  email: () => !!(env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL),
  mpesa: () => ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'MPESA_CALLBACK_SECRET', 'PUBLIC_URL'].every(k => env[k]),
};
const msisdn = p => '254' + String(p).replace(/\D/g, '').slice(-9);
async function call(url, opts) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(`${r.status} ${data.errorMessage || data.message || text.slice(0, 200)}`);
  return data;
}

async function sendSms(phone, message) {
  const host = env.AT_USERNAME === 'sandbox' ? 'api.sandbox.africastalking.com' : 'api.africastalking.com';
  const body = new URLSearchParams({ username: env.AT_USERNAME, to: '+' + msisdn(phone), message });
  if (env.AT_SENDER_ID) body.set('from', env.AT_SENDER_ID);
  const d = await call(`https://${host}/version1/messaging`, { method: 'POST', headers: { apiKey: env.AT_API_KEY, Accept: 'application/json' }, body });
  const to = d.SMSMessageData?.Recipients?.[0];
  // Africa's Talking can answer 200/201 and still reject the recipient
  if (!to || ![100, 101, 102].includes(to.statusCode)) throw new Error(to?.status || d.SMSMessageData?.Message || 'SMS rejected');
}

async function sendEmail(to, name, subject, text, attachments = []) {
  const body = { sender: { email: env.BREVO_SENDER_EMAIL, name: 'Zarawi' }, to: [{ email: to, name }], subject, textContent: text };
  if (attachments.length) body.attachment = attachments.map(a => ({ name: a.name, content: a.data.toString('base64') }));
  await call('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
}

const base = () => env.MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';
async function daraja(route, payload) {
  const basic = Buffer.from(`${env.MPESA_CONSUMER_KEY}:${env.MPESA_CONSUMER_SECRET}`).toString('base64');
  const { access_token } = await call(`${base()}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${basic}` } });
  // Daraja expects the timestamp in Kenyan time (UTC+3)
  const Timestamp = new Date(Date.now() + 3 * 36e5).toISOString().replace(/\D/g, '').slice(0, 14);
  const Password = Buffer.from(env.MPESA_SHORTCODE + env.MPESA_PASSKEY + Timestamp).toString('base64');
  return call(base() + route, { method: 'POST', headers: { Authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ BusinessShortCode: env.MPESA_SHORTCODE, Password, Timestamp, ...payload }) });
}
const stkPush = (phone, amount, ref) => daraja('/mpesa/stkpush/v1/processrequest', {
  TransactionType: env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline', Amount: amount,
  PartyA: msisdn(phone), PartyB: env.MPESA_PARTY_B || env.MPESA_SHORTCODE, PhoneNumber: msisdn(phone),
  CallBackURL: `${env.PUBLIC_URL.replace(/\/$/, '')}/api/payments/callback/${env.MPESA_CALLBACK_SECRET}`,
  AccountReference: ref, TransactionDesc: 'Zarawi plan',
});
const stkQuery = id => daraja('/mpesa/stkpushquery/v1/query', { CheckoutRequestID: id });

module.exports = { ready, sendSms, sendEmail, stkPush, stkQuery, msisdn };
