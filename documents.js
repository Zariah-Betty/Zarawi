// PDF invoices and receipts, built from the payment ledger
const PDFDocument = require('pdfkit');
module.exports = (kind, sub, user) => new Promise(resolve => {
  const d = new PDFDocument({ margin: 50 }), parts = [];
  d.on('data', c => parts.push(c)); d.on('end', () => resolve(Buffer.concat(parts)));
  const receipt = kind === 'receipt';
  d.fontSize(22).text(`Zarawi ${receipt ? 'Payment Receipt' : 'Payment Invoice'}`).moveDown();
  const rows = [['Invoice number', sub.invoice_no], ['Date (UTC)', receipt ? sub.paid_at : sub.created_at], ['Customer', user.full_name], ['Email', user.email], ['M-Pesa number', sub.phone],
    ['Item', 'Zarawi subscription, 30 days'], ['Amount', `KES ${Number(sub.amount).toFixed(2)}`]];
  if (receipt) rows.push(['M-Pesa receipt', sub.receipt || 'Awaiting confirmation code'], ['Checkout reference', sub.checkout_request_id], ['Active until', sub.period_end], ['Status', 'PAID']);
  else rows.push(['Status', sub.status === 'success' ? 'PAID' : 'Payment requested']);
  d.fontSize(12); rows.forEach(([k, v]) => d.text(`${k}: ${v}`).moveDown(0.5));
  d.end();
});
