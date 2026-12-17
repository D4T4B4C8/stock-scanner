// Netlify Blobs storage adapter (used only by the Netlify functions).
import { getStore } from '@netlify/blobs';

export const blobStore = (name) => {
  const s = getStore({ name, consistency: 'strong' });
  return {
    getJSON: (k) => s.get(k, { type: 'json' }),
    setJSON: (k, v) => s.setJSON(k, v),
    getText: (k) => s.get(k),
    setText: (k, v) => s.set(k, v),
    del: (k) => s.delete(k),
  };
};
