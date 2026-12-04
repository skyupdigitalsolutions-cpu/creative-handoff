// File: tests/tenancy/cross-workspace.test.ts

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { registry } from '../../src/openapi/registry.js';
import { newId } from '../../src/utils/id.js';
import { connectTestServices, disconnectTestServices, resetTestData } from '../helpers/db.js';
import { makeWorkspace } from '../helpers/factories.js';

/**
 * Cross-workspace harness (G-16, PRD §22: "Workspace A cannot access Workspace B").
 *
 * Every workspace route documented in OpenAPI (/w/{slug}/…) is called by a member of
 * workspace A using workspace B's slug, and must return 404 GEN-07. Routes are discovered
 * automatically, so each new module is covered as soon as it registers its paths.
 * It also checks every workspace route rejects requests without a token.
 */

interface RouteDefinition {
  type: string;
  route?: { method: string; path: string };
}

const app = createApp({ healthChecks: {} });

const workspaceRoutes = (registry.definitions as RouteDefinition[])
  .filter((d) => d.type === 'route' && d.route?.path.startsWith('/w/{slug}'))
  .map((d) => ({ method: d.route?.method ?? 'get', path: d.route?.path ?? '' }));

/** Fills {slug} with the target workspace and every other {param} with a random ID. */
function urlFor(path: string, slug: string): string {
  return `/api/v1${path.replace('{slug}', slug).replace(/\{(\w+)\}/g, () => newId('xxx'))}`;
}

function call(method: string, url: string) {
  const agent = request(app);
  switch (method) {
    case 'post':
      return agent.post(url).send({});
    case 'put':
      return agent.put(url).send({});
    case 'patch':
      return agent.patch(url).send({});
    case 'delete':
      return agent.delete(url);
    default:
      return agent.get(url);
  }
}

beforeAll(connectTestServices);
beforeEach(resetTestData);
afterAll(disconnectTestServices);

describe('cross-workspace isolation', () => {
  it('finds workspace routes to test', () => {
    expect(workspaceRoutes.length).toBeGreaterThan(0);
  });

  it.each(workspaceRoutes)(
    '$method $path → 404 for a member of another workspace',
    async ({ method, path }) => {
      const { owner: ownerOfA } = await makeWorkspace();
      const { workspace: workspaceB } = await makeWorkspace();

      const res = await call(method, urlFor(path, workspaceB.slug)).set(ownerOfA.auth);
      expect(res.status).toBe(404);
      expect(res.body.messageId).toBe('GEN-07');
    },
  );

  it.each(workspaceRoutes)('$method $path → 401 without a token', async ({ method, path }) => {
    const { workspace } = await makeWorkspace();
    const res = await call(method, urlFor(path, workspace.slug));
    expect(res.status).toBe(401);
  });
});
