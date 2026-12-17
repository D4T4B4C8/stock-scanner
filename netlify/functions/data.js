import { handleData } from '../../src/core.js';
import { blobStore } from '../../src/blobs-adapter.js';

export default (req) => handleData(req, blobStore('jewellery-inventory'));

// /.netlify/functions/data is kept so old saved image links keep working
export const config = { path: ['/api/data', '/.netlify/functions/data'] };
