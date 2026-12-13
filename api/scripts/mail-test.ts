/**
 * Sends one test email with the settings in api/.env, to check that Talos's
 * email works (docs/email.md):
 *
 *   npm run mail:test -- --to you@example.com
 *
 * It uses the same code as the API (MAIL_DRIVER, MAIL_FROM and their settings)
 * and prints only whether it worked, never a secret.
 */
import { loadConfig } from '../src/config.js';
import { createMailer } from '../src/login/mailer.js';

const i = process.argv.indexOf('--to');
const to = i > 0 ? process.argv[i + 1] : undefined;
if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
  console.error('Usage: npm run mail:test -- --to you@example.com');
  process.exit(1);
}
const config = loadConfig();
if (config.MAIL_DRIVER === 'log') console.warn('MAIL_DRIVER=log: the email is only written to a file, not sent.');
const when = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Riyadh' });
try {
  await createMailer(config).send({
    to,
    subject: 'Talos test email | رسالة تجريبية من تالوس',
    text: `هذه رسالة تجريبية من تالوس (${when}).\n\nThis is a test email from Talos (${when}).`,
    html: `<div dir="rtl" lang="ar">هذه رسالة تجريبية من تالوس (${when}).</div><hr><div dir="ltr" lang="en">This is a test email from Talos (${when}).</div>`,
  });
  console.log(`Sent to ${to} from ${config.MAIL_FROM} with ${config.MAIL_DRIVER}. Check the inbox, and the spam folder.`);
} catch (e) {
  console.error(`Not sent: ${(e as Error).message}`);
  process.exit(1);
}
