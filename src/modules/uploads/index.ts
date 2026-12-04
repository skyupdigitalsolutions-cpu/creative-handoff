// File: src/modules/uploads/index.ts

import './uploads.openapi.js';

export { createUploadRoutes } from './uploads.routes.js';
export { expireStaleUploads } from './upload.service.js';
