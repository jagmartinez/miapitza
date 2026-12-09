import { Webhook } from 'standardwebhooks';
import { signWebhook } from '../src/webhook-sign';

const secret = 'whsec_' + Buffer.from('k'.repeat(32)).toString('base64');

test('signWebhook verifies with the standardwebhooks reference library', () => {
  const body = JSON.stringify({ eventId: 'e1', name: 'prueba' });
  const ts = Math.floor(Date.now() / 1000); // verify rechaza > 5 min de diferencia
  const sig = signWebhook(secret, 'msg_1', ts, body);
  expect(sig).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
  expect(() => new Webhook(secret).verify(body, { 'webhook-id': 'msg_1', 'webhook-timestamp': String(ts), 'webhook-signature': sig })).not.toThrow();
});

test('signWebhook signature does not verify against a modified body', () => {
  const ts = Math.floor(Date.now() / 1000);
  const sig = signWebhook(secret, 'msg_1', ts, '{"a":1}');
  expect(() => new Webhook(secret).verify('{"a":2}', { 'webhook-id': 'msg_1', 'webhook-timestamp': String(ts), 'webhook-signature': sig })).toThrow();
});
