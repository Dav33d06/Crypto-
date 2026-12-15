const express = require('express');
const crypto = require('crypto');
const { handleTransfer, handleBitcoinReorg } = require('../middleware/blockchainWatcher');
const router = express.Router();
const SIGNING_KEYS = {
  BTC: process.env.ALCHEMY_SIGNING_KEY_BTC,
  ERC20: process.env.ALCHEMY_SIGNING_KEY_ERC20,
  BEP20: process.env.ALCHEMY_SIGNING_KEY_BEP20
};
const USDT_CONTRACTS = {
  ERC20: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  BEP20: '0x55d398326f99059ff775485246999027b3197955'
};
function verifySignature(signature, rawBody, key) {
  if (!signature || !key) return false;
  const expected = crypto.createHmac('sha256', key).update(rawBody).digest('hex');
  const a = Buffer.from(String(signature)); const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
router.post('/alchemy', express.raw({ type: 'application/json', limit: '2mb' }), async (req, res) => {
  const rawBody = req.body;
  if (!Buffer.isBuffer(rawBody)) return res.status(400).send('Expected raw JSON body');
  let payload;
  try { payload = JSON.parse(rawBody.toString('utf8')); }
  catch { return res.status(400).send('Invalid JSON'); }
  const event = payload.event || {};
  const networkName = String(event.network || payload.network || '').toUpperCase();
  const network = networkName.startsWith('BITCOIN_') ? 'BTC' : networkName.includes('BNB') ? 'BEP20' : (networkName.includes('ETH') || networkName.includes('ARB') || networkName.includes('POLYGON')) ? 'ERC20' : null;
  if (!network) return res.status(400).send('Unsupported Alchemy webhook network');
  const signingKey = SIGNING_KEYS[network];
  if (!verifySignature(req.headers['x-alchemy-signature'], rawBody, signingKey)) return res.status(401).send('Invalid or missing signature');
  if (payload.type !== 'ADDRESS_ACTIVITY' || !Array.isArray(event.activity)) return res.status(200).send('Ignored');
  try {
    for (const activity of event.activity) {
      if (network === 'BTC') {
        const address = String(activity.address || '').trim();
        const txHash = String(activity.txid || '').trim();
        if (!address || !/^[a-f0-9]{64}$/i.test(txHash)) continue;
        if (activity.removed === true || activity.status === 'removed') {
          await handleBitcoinReorg({ txHash, toAddress: address });
          continue;
        }
        if (activity.direction !== 'incoming') continue;
        const satoshis = Number(activity.netValue);
        if (!Number.isSafeInteger(satoshis) || satoshis <= 0) continue;
        await handleTransfer({ network: 'BTC', toAddress: address, amount: satoshis / 1e8, txHash, currency: 'BTC', confirmations: Number(activity.confirmations) || 1 });
      } else {
        if (activity.category !== 'token' || !activity.toAddress || !activity.hash) continue;
        const contract = String(activity.rawContract?.address || activity.log?.address || '').toLowerCase();
        if (contract !== USDT_CONTRACTS[network] || String(activity.asset || '').toUpperCase() !== 'USDT') continue;
        const amount = Number(activity.value);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        await handleTransfer({ network, toAddress: activity.toAddress.toLowerCase(), amount, txHash: activity.hash, currency: 'USDT' });
      }
    }
    return res.status(200).send('OK');
  } catch (e) {
    console.error('Alchemy webhook processing failed:', e.message);
    return res.status(500).send('Webhook processing failed');
  }
});
module.exports = router;
