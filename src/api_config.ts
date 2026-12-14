import { Static, Type } from '@sinclair/typebox';
import fastifyAcceptsSerializer from '@fastify/accepts-serializer';
import { FastifyPluginCallback } from 'fastify';
import { ErrorReply, ErrorResponse, errorReply } from './api/errors';
import { Redis } from 'ioredis';
import { InvalidInputError, NotFoundError } from './utils/error';
import { encrypt, decrypt } from './crypto';

/**
 * Key prefix used for all parameter store entries in Valkey/Redis.
 * This prevents namespace collisions when an app shares the same Valkey
 * instance for its own data storage (sorted sets, hashes, etc.).
 */
export const KEY_PREFIX = 'osc:params:';

export interface ApiConfigOptions {
  redisUrl: URL;
  defaultCacheAge: number;
  encryptionKey?: string;
  configApiKey?: string;
}

/**
 * Envelope stored in Valkey for encrypted (secret) parameters.
 */
export interface SecretEnvelope {
  value: string;
  iv: string;
  tag: string;
  secret: true;
}

function isSecretEnvelope(
  raw: string
): raw is string & { __brand: 'envelope' } {
  try {
    const parsed = JSON.parse(raw);
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      parsed.secret === true &&
      typeof parsed.value === 'string' &&
      typeof parsed.iv === 'string' &&
      typeof parsed.tag === 'string'
    );
  } catch {
    return false;
  }
}

function parseEnvelope(raw: string): SecretEnvelope {
  return JSON.parse(raw) as SecretEnvelope;
}

export const ConfigObject = Type.Object({
  key: Type.String({ description: 'The key of the configuration object' }),
  value: Type.String({ description: 'The value of the configuration object' }),
  secret: Type.Optional(
    Type.Boolean({ description: 'Whether the value is a secret' })
  )
});
export type ConfigObject = Static<typeof ConfigObject>;

export const ConfigInput = Type.Object({
  key: Type.String({ description: 'The key of the configuration object' }),
  value: Type.String({ description: 'The value of the configuration object' }),
  secret: Type.Optional(
    Type.Boolean({ description: 'Whether the value is a secret' })
  )
});
export type ConfigInput = Static<typeof ConfigInput>;

export const ConfigUpdateInput = Type.Object({
  value: Type.String({ description: 'The new value' }),
  secret: Type.Optional(
    Type.Boolean({ description: 'Whether the value is a secret' })
  )
});
export type ConfigUpdateInput = Static<typeof ConfigUpdateInput>;

export const PageQuery = Type.Object({
  match: Type.Optional(Type.String()),
  offset: Type.Optional(Type.Number({ minimum: 0 })),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100 }))
});
export type PageQuery = Static<typeof PageQuery>;

export const ConfigObjectList = Type.Object({
  offset: Type.Number(),
  limit: Type.Number(),
  total: Type.Number(),
  items: Type.Array(ConfigObject),
  skippedKeys: Type.Optional(
    Type.Number({
      description:
        'Number of non-String Valkey keys skipped (shared-store scenario)'
    })
  )
});
export type ConfigObjectList = Static<typeof ConfigObjectList>;

export const SuccessResponse = Type.Object({
  message: Type.String({ description: 'Success message' })
});
export type SuccessResponse = Static<typeof SuccessResponse>;

export const MigrateSecureBody = Type.Object({
  keys: Type.Optional(Type.Array(Type.String())), // omit → migrate all plaintext keys
  dryRun: Type.Optional(Type.Boolean())
});
export type MigrateSecureBody = Static<typeof MigrateSecureBody>;

export const MigrateSecureResult = Type.Object({
  migrated: Type.Array(Type.String()),
  skipped: Type.Array(Type.String()),
  dryRun: Type.Boolean()
});
export type MigrateSecureResult = Static<typeof MigrateSecureResult>;

const SECRET_MASK = '***';

/**
 * Given a raw stored string, return the ConfigObject for display (masked).
 * Secrets are returned with value '***'.
 */
function toDisplayObject(key: string, raw: string): ConfigObject {
  if (isSecretEnvelope(raw)) {
    return { key, value: SECRET_MASK, secret: true };
  }
  return { key, value: raw };
}

/**
 * Given a raw stored string, return the ConfigObject with plaintext decrypted.
 * Used for the authenticated config-to-env endpoint.
 * Caller must ensure encryptionKey is defined before calling with a secret value.
 */
function toPlaintextObject(
  key: string,
  raw: string,
  encryptionKey: string
): ConfigObject {
  if (isSecretEnvelope(raw)) {
    const envelope = parseEnvelope(raw);
    const plaintext = decrypt(
      envelope.value,
      envelope.iv,
      envelope.tag,
      encryptionKey
    );
    return { key, value: plaintext, secret: true };
  }
  return { key, value: raw };
}

/**
 * Read a key with lazy migration support.
 *
 * First checks for the prefixed key. If not found, falls back to the bare
 * (pre-migration) key. When a bare key is found, it is migrated in place:
 * the value is written under the prefixed key and the bare key is deleted.
 */
export async function getWithMigration(
  redis: Redis,
  key: string
): Promise<string | null> {
  let value: string | null;
  try {
    value = await redis.get(KEY_PREFIX + key);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('WRONGTYPE')) {
      console.warn(
        JSON.stringify({
          event: 'skippedNonStringKey',
          key: KEY_PREFIX + key,
          type: 'unknown'
        })
      );
      return null;
    }
    throw err;
  }
  if (value === null) {
    // Fallback: check for bare key (pre-migration data)
    try {
      value = await redis.get(key);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('WRONGTYPE')) {
        console.warn(
          JSON.stringify({
            event: 'skippedNonStringKey',
            key,
            type: 'unknown'
          })
        );
        return null;
      }
      throw err;
    }
    if (value !== null) {
      // Migrate in place: write prefixed, remove bare
      await redis.set(KEY_PREFIX + key, value);
      await redis.del(key);
    }
  }
  return value;
}

/**
 * Determine if the x-config-api-key header carries a valid key matching
 * the expected secret.
 * Returns false when expected is undefined (CONFIG_API_KEY not configured).
 */
function hasConfigApiKey(
  headerValue: string | undefined,
  expected: string | undefined
): boolean {
  if (!headerValue || !expected) return false;
  return headerValue === expected;
}

const apiConfig: FastifyPluginCallback<ApiConfigOptions> = (
  fastify,
  opts,
  next
) => {
  const redis = new Redis(opts.redisUrl.toString());

  fastify.setErrorHandler((error, request, reply) => {
    reply.code(500).send({ reason: error.message });
  });

  fastify.register(fastifyAcceptsSerializer);

  // GET /ready — readiness probe. Pings the existing Redis client only; it
  // never scans keys and needs no x-config-api-key.
  fastify.get<{ Reply: SuccessResponse | ErrorResponse }>(
    '/ready',
    {
      schema: {
        description: 'Readiness probe: 200 when the Redis connection answers',
        response: {
          200: SuccessResponse,
          503: ErrorResponse
        }
      }
    },
    async (_request, reply) => {
      try {
        await redis.ping();
        return reply.code(200).send({ message: 'ready' });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(503).send({ reason: 'Redis not ready: ' + msg });
      }
    }
  );

  // POST /config — create a parameter (optionally secret)
  fastify.post<{ Body: ConfigInput; Reply: ConfigObject | ErrorResponse }>(
    '/config',
    {
      schema: {
        description: 'Create a new configuration object',
        body: ConfigInput,
        response: {
          200: ConfigObject,
          400: ErrorResponse,
          500: ErrorResponse
        }
      }
    },
    async (request, reply) => {
      try {
        const { key, value, secret } = request.body;
        let storedValue: string;

        if (secret) {
          if (!opts.encryptionKey) {
            return reply.code(400).send({
              reason:
                'Encryption not configured: PARAMETER_ENCRYPTION_KEY is required for secret parameters'
            });
          }
          const keyBuf = Buffer.from(opts.encryptionKey, 'base64');
          if (
            keyBuf.length !== 16 &&
            keyBuf.length !== 24 &&
            keyBuf.length !== 32
          ) {
            return reply.code(400).send({
              reason:
                'Parameter store encryption key is invalid or not configured correctly. Recreate the parameter store via setup-parameter-store.'
            });
          }
          const { encrypted, iv, tag } = encrypt(value, opts.encryptionKey);
          const envelope: SecretEnvelope = {
            value: encrypted,
            iv,
            tag,
            secret: true
          };
          storedValue = JSON.stringify(envelope);
          console.info(
            JSON.stringify({ key, secret: true, action: 'create' }),
            'Secret parameter created'
          );
        } else {
          storedValue = value;
        }

        const res = await redis.set(KEY_PREFIX + key, storedValue);
        if (res !== 'OK') {
          throw new InvalidInputError({ reason: 'Failed to set value' });
        }
        reply.code(200).send({
          key,
          value: secret ? SECRET_MASK : value,
          secret: secret || undefined
        });
      } catch (error) {
        errorReply(reply as ErrorReply, error);
      }
    }
  );

  // PUT /config/:key — update a parameter value (re-encrypt if secret)
  fastify.put<{
    Params: { key: string };
    Body: ConfigUpdateInput;
    Reply: ConfigObject | ErrorResponse;
  }>(
    '/config/:key',
    {
      schema: {
        description: 'Update an existing configuration object',
        body: ConfigUpdateInput,
        response: {
          200: ConfigObject,
          400: ErrorResponse,
          404: ErrorResponse,
          500: ErrorResponse
        }
      }
    },
    async (request, reply) => {
      try {
        const { key } = request.params;
        const { value, secret: newSecret } = request.body;

        const existing = await getWithMigration(redis, key);
        if (existing === null) {
          throw new NotFoundError({ id: key });
        }

        const wasSecret = isSecretEnvelope(existing);

        // Reject downgrade: secret -> non-secret
        if (wasSecret && newSecret === false) {
          throw new InvalidInputError({
            reason: 'Cannot convert a secret parameter to non-secret'
          });
        }

        // Determine effective secret flag: once secret, always secret
        const effectiveSecret = wasSecret || newSecret === true;

        let storedValue: string;
        if (effectiveSecret) {
          if (!opts.encryptionKey) {
            return reply.code(400).send({
              reason:
                'Encryption not configured: PARAMETER_ENCRYPTION_KEY is required for secret parameters'
            });
          }
          const keyBuf = Buffer.from(opts.encryptionKey as string, 'base64');
          if (
            keyBuf.length !== 16 &&
            keyBuf.length !== 24 &&
            keyBuf.length !== 32
          ) {
            return reply.code(400).send({
              reason:
                'Parameter store encryption key is invalid or not configured correctly. Recreate the parameter store via setup-parameter-store.'
            });
          }
          const { encrypted, iv, tag } = encrypt(
            value,
            opts.encryptionKey as string
          );
          const envelope: SecretEnvelope = {
            value: encrypted,
            iv,
            tag,
            secret: true
          };
          storedValue = JSON.stringify(envelope);
          console.info(
            JSON.stringify({ key, secret: true, action: 'update' }),
            'Secret parameter updated'
          );
        } else {
          storedValue = value;
        }

        const res = await redis.set(KEY_PREFIX + key, storedValue);
        if (res !== 'OK') {
          throw new InvalidInputError({ reason: 'Failed to update value' });
        }
        reply.code(200).send({
          key,
          value: effectiveSecret ? SECRET_MASK : value,
          secret: effectiveSecret || undefined
        });
      } catch (error) {
        errorReply(reply as ErrorReply, error);
      }
    }
  );

  // GET /config — list all parameters (masked), or plaintext for auth callers
  fastify.get<{
    Querystring: PageQuery;
    Reply: ConfigObjectList | ErrorResponse;
  }>(
    '/config',
    {
      schema: {
        description: 'Get all configuration objects in a paginated list',
        querystring: PageQuery,
        response: {
          200: ConfigObjectList,
          500: ErrorResponse
        }
      }
    },
    async (request, reply) => {
      try {
        const authenticated =
          !!opts.encryptionKey &&
          hasConfigApiKey(
            request.headers['x-config-api-key'] as string | undefined,
            opts.configApiKey
          );

        const limit = request.query.limit || 20;
        const offset = request.query.offset || 0;
        const matchPattern = request.query.match
          ? KEY_PREFIX + request.query.match
          : KEY_PREFIX + '*';

        // Iteratively SCAN for ALL prefixed keys matching the pattern.
        // A single scan() call only inspects ~COUNT hash slots and silently
        // misses keys in later slots. Iterate until cursor returns to '0'.
        const allPrefixedKeys: string[] = [];
        {
          let scanCursor = '0';
          do {
            const [nextCursor, batch] = await redis.scan(
              scanCursor,
              'MATCH',
              matchPattern,
              'COUNT',
              100
            );
            allPrefixedKeys.push(...batch);
            scanCursor = nextCursor;
          } while (scanCursor !== '0');
        }

        // Iteratively SCAN for ALL keys to find bare legacy keys (pre-migration
        // format), excluding anything that already starts with the prefix.
        const bareKeys: string[] = [];
        {
          let scanCursor = '0';
          do {
            const [nextCursor, batch] = await redis.scan(
              scanCursor,
              'MATCH',
              '*',
              'COUNT',
              100
            );
            for (const k of batch) {
              if (
                !k.startsWith(KEY_PREFIX) &&
                (request.query.match
                  ? k.match(
                      new RegExp(
                        '^' + request.query.match.replace(/\*/g, '.*') + '$'
                      )
                    )
                  : true)
              ) {
                bareKeys.push(k);
              }
            }
            scanCursor = nextCursor;
          } while (scanCursor !== '0');
        }

        let skippedKeys = 0;

        // Filter bare keys to String-only in one pipeline round-trip
        const bareStringKeys: string[] = [];
        if (bareKeys.length > 0) {
          const barePipeline = redis.pipeline();
          for (const bareKey of bareKeys) barePipeline.type(bareKey);
          const bareTypeResults = (await barePipeline.exec()) ?? [];
          bareKeys.forEach((bareKey, i) => {
            const [err, type] = bareTypeResults[i] ?? [null, 'none'];
            if (err || type !== 'string') {
              if (!err) {
                console.warn(
                  JSON.stringify({
                    event: 'skippedNonStringKey',
                    key: bareKey,
                    type
                  })
                );
                skippedKeys++;
              }
              return;
            }
            bareStringKeys.push(bareKey);
          });
        }

        // Migrate bare keys in place and collect their values
        const bareItems: ConfigObject[] = [];
        for (const bareKey of bareStringKeys) {
          let value: string | null;
          try {
            value = await redis.get(bareKey);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('WRONGTYPE')) {
              console.warn(
                JSON.stringify({
                  event: 'skippedNonStringKey',
                  key: bareKey,
                  type: 'unknown-race'
                })
              );
              skippedKeys++;
              continue;
            }
            throw err;
          }
          if (value !== null) {
            await redis.set(KEY_PREFIX + bareKey, value);
            await redis.del(bareKey);
            bareItems.push(
              authenticated && opts.encryptionKey
                ? toPlaintextObject(bareKey, value, opts.encryptionKey)
                : toDisplayObject(bareKey, value)
            );
          }
        }

        // Filter prefixed keys to String-only in one pipeline round-trip
        const prefixedStringKeys: string[] = [];
        if (allPrefixedKeys.length > 0) {
          const prefixedPipeline = redis.pipeline();
          for (const k of allPrefixedKeys) prefixedPipeline.type(k);
          const prefixedTypeResults = (await prefixedPipeline.exec()) ?? [];
          allPrefixedKeys.forEach((k, i) => {
            const [err, type] = prefixedTypeResults[i] ?? [null, 'none'];
            if (err || type !== 'string') {
              if (!err) {
                console.warn(
                  JSON.stringify({
                    event: 'skippedNonStringKey',
                    key: k,
                    type
                  })
                );
                skippedKeys++;
              }
              return;
            }
            prefixedStringKeys.push(k);
          });
        }

        // Collect values for ALL prefixed string keys
        const prefixedItems: ConfigObject[] = [];
        for (const k of prefixedStringKeys) {
          let value: string | null;
          try {
            value = await redis.get(k);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('WRONGTYPE')) {
              console.warn(
                JSON.stringify({
                  event: 'skippedNonStringKey',
                  key: k,
                  type: 'unknown-race'
                })
              );
              skippedKeys++;
              continue;
            }
            throw err;
          }
          if (value) {
            const itemKey = k.slice(KEY_PREFIX.length);
            prefixedItems.push(
              authenticated && opts.encryptionKey
                ? toPlaintextObject(itemKey, value, opts.encryptionKey)
                : toDisplayObject(itemKey, value)
            );
          }
        }

        // Combine all items and paginate in memory.
        // bareItems were already migrated to prefixed keys above, so they appear
        // as normal prefixed items on subsequent calls.
        const allItems = [...prefixedItems, ...bareItems];
        const total = allItems.length;
        const page = allItems.slice(offset, offset + limit);
        const nextOffset = offset + limit < total ? offset + limit : 0;

        reply
          .code(200)
          .header('Cache-Control', 'no-store')
          .send({
            offset: nextOffset,
            limit,
            total,
            items: page,
            ...(skippedKeys > 0 ? { skippedKeys } : {})
          });
      } catch (err) {
        errorReply(reply as ErrorReply, err);
      }
    }
  );

  // GET /config/:key — get a single parameter (masked), or plaintext for auth callers
  fastify.get<{
    Params: { key: string };
    Reply: ConfigObject | ErrorResponse;
  }>(
    '/config/:key',
    {
      config: {
        serializers: [
          {
            regex: /^text\/plain$/,
            serializer: (data: ConfigObject) => {
              return data.value;
            }
          }
        ]
      },
      schema: {
        description: 'Get a configuration object by key',
        response: {
          200: ConfigObject,
          404: ErrorResponse,
          500: ErrorResponse
        }
      }
    },
    async (request, reply) => {
      try {
        const authenticated =
          !!opts.encryptionKey &&
          hasConfigApiKey(
            request.headers['x-config-api-key'] as string | undefined,
            opts.configApiKey
          );

        const raw = await getWithMigration(redis, request.params.key);
        if (!raw) {
          throw new NotFoundError({ id: request.params.key });
        }

        const result =
          authenticated && opts.encryptionKey
            ? toPlaintextObject(request.params.key, raw, opts.encryptionKey)
            : toDisplayObject(request.params.key, raw);

        reply
          .code(200)
          .header('Cache-Control', `max-age=${opts.defaultCacheAge}`)
          .send(result);
      } catch (error) {
        errorReply(reply as ErrorReply, error);
      }
    }
  );

  // POST /migrate/secure — bulk re-encrypt all (or specified) plaintext keys
  fastify.post<{
    Body: MigrateSecureBody;
    Reply: MigrateSecureResult | ErrorResponse;
  }>(
    '/migrate/secure',
    {
      schema: {
        description:
          'Migrate plaintext parameters to encrypted envelopes in bulk',
        body: MigrateSecureBody,
        response: {
          200: MigrateSecureResult,
          400: ErrorResponse,
          401: ErrorResponse,
          500: ErrorResponse
        }
      }
    },
    async (request, reply) => {
      try {
        // Auth: require x-config-api-key header
        if (
          !hasConfigApiKey(
            request.headers['x-config-api-key'] as string | undefined,
            opts.configApiKey
          )
        ) {
          return reply.code(401).send({ reason: 'Unauthorized' });
        }

        // Require encryption key to be configured
        if (!opts.encryptionKey) {
          return reply.code(400).send({
            reason: 'PARAMETER_ENCRYPTION_KEY is not configured'
          });
        }

        const { keys: requestedKeys, dryRun = false } = request.body;

        // Determine which Redis keys to inspect
        let redisKeys: string[];
        if (requestedKeys && requestedKeys.length > 0) {
          // Caller supplied explicit keys — map to prefixed form
          redisKeys = requestedKeys.map((k) => KEY_PREFIX + k);
        } else {
          // SCAN for all keys under the prefix
          let cursor = '0';
          redisKeys = [];
          do {
            const [nextCursor, batch] = await redis.scan(
              cursor,
              'MATCH',
              KEY_PREFIX + '*',
              'COUNT',
              100
            );
            redisKeys.push(...batch);
            cursor = nextCursor;
          } while (cursor !== '0');
        }

        const migrated: string[] = [];
        const skipped: string[] = [];

        for (const redisKey of redisKeys) {
          const raw = await redis.get(redisKey);
          if (raw === null) {
            // Key not found — silently skip
            continue;
          }

          const shortKey = redisKey.slice(KEY_PREFIX.length);

          if (isSecretEnvelope(raw)) {
            skipped.push(shortKey);
          } else {
            migrated.push(shortKey);
            if (!dryRun) {
              const keyBuf = Buffer.from(
                opts.encryptionKey as string,
                'base64'
              );
              if (
                keyBuf.length !== 16 &&
                keyBuf.length !== 24 &&
                keyBuf.length !== 32
              ) {
                return reply.code(400).send({
                  reason:
                    'Parameter store encryption key is invalid or not configured correctly. Recreate the parameter store via setup-parameter-store.'
                });
              }
              const { encrypted, iv, tag } = encrypt(
                raw,
                opts.encryptionKey as string
              );
              const envelope: SecretEnvelope = {
                value: encrypted,
                iv,
                tag,
                secret: true
              };
              await redis.set(redisKey, JSON.stringify(envelope));
              console.info(
                JSON.stringify({
                  key: shortKey,
                  secret: true,
                  action: 'migrate'
                }),
                'Parameter migrated to encrypted envelope'
              );
            }
          }
        }

        reply.code(200).send({ migrated, skipped, dryRun });
      } catch (error) {
        errorReply(reply as ErrorReply, error);
      }
    }
  );

  // DELETE /config/:key
  fastify.delete<{
    Params: { key: string };
    Reply: SuccessResponse | ErrorResponse;
  }>(
    '/config/:key',
    {
      schema: {
        description: 'Delete a configuration object by key',
        response: {
          200: SuccessResponse,
          404: ErrorResponse,
          500: ErrorResponse
        }
      }
    },
    async (request, reply) => {
      try {
        const raw = await getWithMigration(redis, request.params.key);
        if (!raw) {
          throw new NotFoundError({ id: request.params.key });
        }

        if (isSecretEnvelope(raw)) {
          console.info(
            JSON.stringify({
              key: request.params.key,
              secret: true,
              action: 'delete'
            }),
            'Secret parameter deleted'
          );
        }

        // At this point the key has been migrated (if it was bare), so always
        // delete the prefixed version.
        await redis.del(KEY_PREFIX + request.params.key);
        reply.code(200).send({ message: 'Deleted' });
      } catch (error) {
        errorReply(reply as ErrorReply, error);
      }
    }
  );

  next();
};

export default apiConfig;
