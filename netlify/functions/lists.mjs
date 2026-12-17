import { handleLists } from '../../src/core.js';
import { blobStore } from '../../src/blobs-adapter.js';

export default (req) => handleLists(req, blobStore('leftlists'));

export const config = { path: ['/api/lists', '/.netlify/functions/lists'] };
