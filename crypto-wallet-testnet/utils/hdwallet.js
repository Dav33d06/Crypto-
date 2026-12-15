const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync } = require('@scure/bip39');
const { ethers } = require('ethers');

const MASTER_MNEMONIC = process.env.WALLET_MNEMONIC;
if (!MASTER_MNEMONIC) {
  console.warn('⚠️ WALLET_MNEMONIC not set — using dev fallback (DO NOT USE IN PRODUCTION)');
}

const seed = mnemonicToSeedSync(
  MASTER_MNEMONIC ||
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
);
const master = HDKey.fromMasterSeed(seed);

const PATHS = {
  ERC20: (i) => `m/44'/60'/0'/0/${i}`,
  BEP20: (i) => `m/44'/60'/0'/0/${i}`,
  BTC: (i) => `m/84'/0'/0'/0/${i}`
};


const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function bech32Polymod(values) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
  }
  return chk >>> 0;
}
function bech32HrpExpand(hrp) {
  return [...hrp].map(c => c.charCodeAt(0) >>> 5).concat([0], [...hrp].map(c => c.charCodeAt(0) & 31));
}
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const out = []; const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >>> from) throw new Error('Invalid bit-group value');
    acc = (acc << from) | value; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >>> bits) & maxv); }
  }
  if (pad) { if (bits) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error('Invalid bit conversion padding');
  return out;
}
function deriveBitcoinSegwitAddress(pubKey) {
  const compressed = Buffer.from(pubKey);
  const sha = require('crypto').createHash('sha256').update(compressed).digest();
  const hash160 = require('crypto').createHash('ripemd160').update(sha).digest();
  const data = [0, ...convertBits([...hash160], 8, 5, true)];
  const hrp = 'bc';
  const values = bech32HrpExpand(hrp).concat(data, [0,0,0,0,0,0]);
  const mod = bech32Polymod(values) ^ 1;
  const checksum = Array.from({length:6}, (_, i) => (mod >>> (5 * (5-i))) & 31);
  return hrp + '1' + data.concat(checksum).map(v => BECH32_CHARSET[v]).join('');
}

/* ---------------- PUBLIC API ---------------- */

function destroy() { try { master.wipePrivateData?.(); } catch {} }

function deriveAddress(network, index) {
  const path = PATHS[network];
  if (!path) throw new Error(`Unsupported network: ${network}`);

  const child = master.derive(path(index));
  if (!child.publicKey) throw new Error('Failed to derive key');

  switch (network) {
    case 'ERC20':
    case 'BEP20':
      return deriveEvmAddress(child.publicKey);
    case 'BTC':
      return deriveBitcoinSegwitAddress(child.publicKey);
    default:
      throw new Error(`Unsupported network: ${network}`);
  }
}

function derivePrivateKey(network, index) {
  const path = PATHS[network];
  if (!path) throw new Error(`Unsupported network: ${network}`);

  const child = master.derive(path(index));
  const pk = child.privateKey;

  if (!pk) throw new Error('Failed to derive private key');
  return Buffer.from(pk).toString('hex');
}

/* ---------------- EVM address derivation ---------------- */
function deriveEvmAddress(pubKey) {
  // ethers.computeAddress accepts the compressed pubkey
  // and returns the correct checksummed address
  const hexPubKey = '0x' + Buffer.from(pubKey).toString('hex');
  return ethers.computeAddress(hexPubKey);
}

module.exports = {
  deriveAddress,
  derivePrivateKey,
  destroy,
  PATHS
};