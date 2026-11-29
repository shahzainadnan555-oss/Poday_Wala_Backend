/**
 * Addresses routes - OWNER: ENGAGEMENT. Prefix /api/v1/me/addresses (signed-in user, own addresses
 * only). Contract: docs/api/engagement.md.
 *
 *   GET    /               ?page=&pageSize= → page of AddressDTO (default first)
 *   POST   /               → 201 AddressDTO
 *   GET    /:id            → AddressDTO
 *   PATCH  /:id            → AddressDTO
 *   DELETE /:id            → 204
 *   POST   /:id/default    → AddressDTO
 */
import type { FastifyPluginAsync } from 'fastify';

import { authUser, requireAuth } from '../../lib/auth/guards';
import { idParamsSchema, pageQuerySchema, parseBody, parseParams, parseQuery } from '../../lib/http';
import { perUserLimit } from '../notifications/rate-limit';
import { createAddressBody, updateAddressBody } from './schemas';
import { createAddress, deleteAddress, getAddress, listAddresses, setDefaultAddress, updateAddress } from './service';

const writeLimit = perUserLimit(60, '1 minute');

const addressesRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth }, async (req) => {
    const query = parseQuery(pageQuerySchema, req);
    return listAddresses(authUser(req).id, query);
  });

  app.post('/', { preHandler: requireAuth, config: writeLimit }, async (req, reply) => {
    const body = parseBody(createAddressBody, req);
    return reply.code(201).send(await createAddress(authUser(req).id, body));
  });

  app.get('/:id', { preHandler: requireAuth }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return getAddress(authUser(req).id, id);
  });

  app.patch('/:id', { preHandler: requireAuth, config: writeLimit }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(updateAddressBody, req);
    return updateAddress(authUser(req).id, id, body);
  });

  app.delete('/:id', { preHandler: requireAuth, config: writeLimit }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await deleteAddress(authUser(req).id, id);
    return reply.code(204).send();
  });

  app.post('/:id/default', { preHandler: requireAuth, config: writeLimit }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return setDefaultAddress(authUser(req).id, id);
  });
};

export default addressesRoutes;
