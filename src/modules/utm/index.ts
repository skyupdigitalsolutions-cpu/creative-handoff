// File: src/modules/utm/index.ts

import './utm.openapi.js';

export { createUtmRulesRoutes } from './utm.routes.js';
export { formatOf, getUtmRules, type UtmRulesView, type UtmTemplateView } from './utm-rules.service.js';