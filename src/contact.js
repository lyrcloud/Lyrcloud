// lyrcloud.com contact sales form: each message goes on the "Lyrcloud leads" sheet in Lyrsoft Work, into the
// support@lyrcloud.com inbox in Lyrsoft Mail, and to the admin by email (POST /public/contact on the Lyrsoft work
// API, product "lyrcloud"; api/work/leads.mjs in the Lyrsoft repo). People who tick the box also join the
// newsletter audience through the Lyrsoft Marketing form.
import { LYRSOFT_API } from './config.js';
import { sendToLyrForm, LYR_FORMS } from './lyr-forms.js';

const form = document.querySelector('#contact-form');
const status = document.querySelector('#contact-status');

async function sendLead(data) {
  const message = data.traffic ? `${data.message}\n\nMonthly traffic: ${data.traffic}` : data.message;
  const response = await fetch(`${LYRSOFT_API}/public/contact`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ product: 'lyrcloud', name: data.name, email: data.email, company: data.company, service: data.interest, message, website: data.website }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || body.message || 'Couldn’t send. Please try again.');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  status.classList.remove('form-error-text', 'form-ok-text');
  status.textContent = 'Sending…';
  const data = Object.fromEntries(new FormData(form));
  try {
    await sendLead(data);
    if (data.subscribe === 'yes') await sendToLyrForm(LYR_FORMS.newsletter, { email: data.email, name: data.name }).catch(() => {});
    form.reset();
    status.classList.add('form-ok-text');
    status.textContent = 'Thanks! We’ll reply within one business day.';
  } catch (error) {
    status.classList.add('form-error-text');
    status.textContent = error instanceof TypeError ? 'Can’t reach us right now. Email support@lyrcloud.com instead.' : error.message;
  } finally {
    button.disabled = false;
  }
});
