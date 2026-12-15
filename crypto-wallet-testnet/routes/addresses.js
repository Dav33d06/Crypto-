const express = require('express');
const Address = require('../models/Address');
const { auth } = require('../middleware/auth');
const router = express.Router();

router.get('/', auth, async (req, res) => {
  const list = await Address.find({ user: req.user._id }).sort({ createdAt: -1 });
  res.json(list);
});

router.post('/', auth, async (req, res) => {
  const { label, address, network = 'BTC' } = req.body;
  if (!label || !address) return res.status(400).json({ error: 'Label and address required' });
  const valid = network === 'BTC' ? /^(bc1[ac-hj-np-z02-9]{11,87}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(address) : ['ERC20','BEP20'].includes(network) && /^0x[a-fA-F0-9]{40}$/.test(address);
  if (!valid) return res.status(400).json({ error: 'Invalid address format for selected network' });
  try {
    const a = await Address.create({ user: req.user._id, label, address, network });
    res.json(a);
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: 'Address already saved' });
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:id', auth, async (req, res) => {
  await Address.deleteOne({ _id: req.params.id, user: req.user._id });
  res.json({ ok: true });
});

module.exports = router;