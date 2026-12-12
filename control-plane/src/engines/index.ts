import type { Config } from '../config.ts'
import type { EngineDriver, EngineName } from './types.ts'
import { createPostgresDriver } from './postgres.ts'
import { createMariadbDriver } from './mariadb.ts'
import { createMongoDriver } from './mongo.ts'
import { createS3Driver } from './s3.ts'

// Hanya engine yang diaktifkan (env ENGINES) yang punya driver
export type Engines = Partial<Record<EngineName, EngineDriver>>

const DRIVERS: Record<EngineName, (cfg: Config) => EngineDriver> = {
  postgres: cfg => createPostgresDriver(cfg.engines.postgres!.adminUrl),
  mariadb: cfg => createMariadbDriver(cfg.engines.mariadb!.adminUrl),
  mongo: cfg => createMongoDriver(cfg.engines.mongo!.adminUrl),
  s3: cfg => {
    const c = cfg.engines.s3!
    return createS3Driver({
      adminUrl: c.adminUrl, adminToken: c.s3!.adminToken, endpoint: c.s3!.endpoint, region: c.s3!.region,
      platformKeyName: `datadock-platform${cfg.tenantPrefix ? '-' + cfg.tenantPrefix.slice(0, -1) : ''}`,
    })
  },
}

export function createEngines(cfg: Config): Engines {
  return Object.fromEntries(Object.keys(cfg.engines).map(e => [e, DRIVERS[e as EngineName](cfg)]))
}

export function engineDriver(engines: Engines, name: EngineName): EngineDriver {
  const d = engines[name]
  if (!d) throw new Error(`engine ${name} tidak aktif (env ENGINES)`)
  return d
}

export async function closeEngines(e: Engines) {
  await Promise.allSettled(Object.values(e).map(d => d.close()))
}

export * from './types.ts'
