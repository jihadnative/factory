import type { FactoryObject } from "./factory-object.js";
import type { WorldObject } from "./world-object.js";

export interface Env {
  FACTORY: DurableObjectNamespace<FactoryObject>;
  WORLD: DurableObjectNamespace<WorldObject>;
  ARTIFACTS: R2Bucket;
  ASSETS: Fetcher;
  /** Bearer token for the owner's clients. Unset = open (local dev only). */
  OWNER_TOKEN?: string;
  /** Bearer token runners use to claim and report jobs. */
  RUNNER_TOKEN?: string;
}

export const world = (env: Env) => env.WORLD.get(env.WORLD.idFromName("world"));
export const factory = (env: Env, id: string) => env.FACTORY.get(env.FACTORY.idFromName(id));
