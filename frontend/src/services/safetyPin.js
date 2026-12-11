import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { classifyPin, makeRecord, pinProblem } from '../offline/pinLogic';

/** The two PINs, kept only as salted hashes in the phone's secure storage. */
const KEY = 'safetours.pins';
const hash = (text) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);

const read = async () => {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
};

export const safetyPin = {
  isSet: async () => Boolean(await read()),

  async set(safe, duress) {
    const problem = pinProblem(safe, duress);
    if (problem) return { ok: false, problem };
    const salt = Crypto.randomUUID();
    await SecureStore.setItemAsync(KEY, JSON.stringify(await makeRecord(safe, duress, salt, hash)));
    return { ok: true };
  },

  /** 'safe' | 'duress' | null (wrong PIN) */
  check: async (pin) => classifyPin(pin, await read(), hash),

  clear: () => SecureStore.deleteItemAsync(KEY),
};
